# Gorda API Agents

This document explains the agents (long-running services, jobs, and helper modules) that make up the Gorda automation stack. Each agent encapsulates specific responsibilities so the team can reason about scaling, alerting, and on-call runbooks.

## 1. Runtime Agents

### 1.1 HTTP + Socket Hub (`src/app.ts`)
- Boots the Express server, HTTPS mirror, and attaches Socket.IO.
- Wires controllers under `/src/Api/Controllers/**` for WhatsApp webhooks, notifications, polygon uploads, and admin dashboard routes.
- Registers Sentry, CORS, static assets, and JSON parsing middleware.
- Owns the lifecycle of WhatsApp client instances (see below) via the dependency `Store` + `Container` bootstrap.
- Fails fast at boot, before any `WhatsAppClient` is built, if the Node runtime is below the floor Baileys 7.x requires (`>= 20.19.0`) — see `Helpers/NodeVersionGuard.ts`.

### 1.2 WhatsApp Client Agent (`src/Services/whatsapp/WhatsAppClient.ts`)
- Spins up one instance per configured `WpClient` entry.
- Bridges outbound messages from repositories/services to WhatsApp transports (Baileys or the official API, depending on client metadata) — the only two supported transports.
- Emits session state (QR, connection status, events) to Socket.IO for the admin UI under `wpServices[client.id]`.
- Delegates message classification to the chatbot service and persists audit trails via repositories.
- **Baileys transport (`@whiskeysockets/baileys` 7.0.0-rc14, ESM-only, loaded via Node's `require(esm)` — hence the Node floor above)**: no on-disk `store.json`; a bounded in-process cache of the messages this line sent serves `getMessage` retries instead, `syncFullHistory` is disabled, reconnect attempts back off up to 60s and reset on a successful `open`, and the session folder is deleted only on an explicit logout. Inbound senders under a `@lid` JID are resolved to a phone number before the message reaches the chatbot (unresolvable senders are audit-logged and skipped). The typing indicator sends a `composing` presence update. Catalog messages with buttons or lists render as numbered text, and a plain-text option pick against the chat's latest offered options is promoted back to an interactive reply.
- **Official (Cloud API) transport**: `MessageController.classifyInboundType` sorts every inbound message into `processable` (text, location, interactive, or anything carrying text), `media` (`audio`/`ptt`/`image`/`video`/`document`, with a caption treated as text) or `ignore` (everything else, including `unsupported`, `reaction`, `sticker`, `contacts`) — only `media` gets a single `MESSAGE_TYPE_NOT_SUPPORTED` catalog reply when the line's chatbot is enabled, `ignore` is silently logged (`inbound_ignored_type`) and never reaches the chatbot. A `list` interactive body also carries the numbered row titles (continuous across sections, 1024-char cap) so the candidates are visible without opening the picker, and a plain-text reply matching an offered number or name is promoted to the same `list_reply`/`button_reply` the Baileys path already synthesizes.
- **Official BSUID resolution**: Meta identifies some senders only by a Business-Scoped User ID (`CO.<id>`, `messages[].from_user_id` / `value.contacts[].user_id`) when the customer has a WhatsApp username and the line has had no contact with their number recently — `messages[].from` and `contacts[].wa_id` are then absent. `resolveOfficialSender.ts` resolves the phone through a strict precedence (`from` → `value.contacts[].wa_id` → a previously linked BSUID via `Store.findClientByUserId` → unknown); an unresolved sender triggers a rate-limited `OfficialClient.requestContactInfo` (Meta's `request_contact_info` interactive button) instead of crashing, with the triggering message held pending (`BsuidPendingStore`, in-memory, 30-minute TTL) until the customer shares their phone via a `contacts`-type reply with `origin: 'contact_request'`, which links the BSUID to the attested phone (`clients.wp_user_id`) and replays the pending message, or sends `GREETING` if nothing is pending (e.g. after a restart). As with Baileys' `@lid`, the BSUID itself is never promoted into the phone-keyed `clients.id`/chat/session domain — it lives only in `clients.wp_user_id` and `Store.clientsByUserId`.

### 1.3 Chatbot Orchestrator (`src/Services/chatBot/**`)
- Turn pipeline: `Session.addMsg` → BullMQ delayed job → `processConversationTurn` → `Session.processMessage` → `TurnDispatcher.dispatchTurn` (turn gate, supersede gate, typing indicator, outbound persistence all stay).
- **Service-action pre-dispatch** (`serviceActions/`, design D9): before any status or line-mode check, the merged turn is classified by the pure `classifyServiceAction` as `CANCEL` / `CONFIRM_CANCEL` / `INSIST` / `KEEP` — button ids (case-insensitive, including the legacy `cancelar` id), or text containing a form of "cancelar" (ambiguous — a question mark, an interrogative opener, or a negation near the verb — gets `CONFIRM_CANCEL` instead of a clear `CANCEL`). Two entry points wire it: `WhatsAppClient.onMessageReceived` classifies button replies and text from a chat with no active session (no turn pipeline exists for those, so each message is classified alone); `TurnDispatcher` classifies the merged turn once a session exists (`CANCEL`/`CONFIRM_CANCEL`/`KEEP` short-circuit only when a service is actually bound, otherwise the turn falls through to the normal flow; `INSIST` always short-circuits — it is also the re-book-ticket seam below). `ActiveServiceResolver.resolveActiveService` finds the service (the session's `service_id` first, else RTDB `services` by status, filtered in memory by client and line) and `ServiceActionExecutor.executeServiceAction` runs `cancelService`/`insistService` or sends `CONFIRM_CANCEL`, logging one `service_action` line per classified action.
- **Silence** (design D7): `TurnDispatcher` returns with no reply and no model call when a service exists and the merged turn is only courtesy/acknowledgment words (`MessageHelper.isCourtesyMessage`, extended with acknowledgments like "me avisas") or only a GPS location. `WhatsAppClient.isProcessableMsg` applies the same courtesy filter on `chatBot` lines when no session is active (previously `assistant`-only), so "gracias" after a finished ride never opens a session.
- `TurnDispatcher.dispatchTurn` then reads **line mode** from `Store` (`chatBot`, `assistant`, `agentInTrip`), not a per-status handler class:
  - `wpNotifications` line: no session, no dispatch — `WhatsAppClient`/`serviceChanged` send lifecycle catalog messages straight from RTDB notifications.
  - `assistant` line: the deterministic `LocationAssistantFlow` (`chatBot/assistant/` + `chatBot/deterministic/`) — no model call. A location message resolves the client silently (`ensureClient`) and books through the shared `PinBooking.bookPin` immediately, with no wait for a name, reference or comment; the optional requesting-service prompt is sent only once the service already exists. A later note in `REQUESTING_SERVICE` goes through `DeterministicHandlers.handleRequestingServiceMessage`.
  - `chatBot` line: `SUPPORT`/`COMPLETED` no-op; a `BOOKING` turn carrying a GPS location is handled by `TurnDispatcher.handleBookingPin` through the same `PinBooking` module (pin-only: booked directly, no model call at all; pin-plus-text: place pre-set, the accompanying text kept as `session.state.comment` via the pure `PinTextNote.pinTextNote` — dropped only when it is a question, a courtesy message, or made only of stop/non-place/request-filler words — then the agent turn runs, so the backend's own comment survives even when the model emits no `set_comment`); otherwise `BOOKING`/`REQUESTING_SERVICE` → the agent turn; `SERVICE_IN_PROGRESS` → the agent turn only when `agentInTrip` is on, otherwise a cancel-only deterministic fallback (mostly superseded by the service-action step above).
- **Pin booking without a model call** (`PinBooking.ts`, design D3): one shared `resolvePinPlace`/`bookPin` pair used by both the `chatBot` dispatcher and the `assistant` flow — coverage check (single-city deployment, hardcoded `popayan`) → `PinPlaceResolver.resolve` (haversine nearest place over the cached catalog below: the pin's own name, else "Cerca de X" within `PIN_NEAR_METERS`, else "X (a N m/km)" within `PIN_FAR_METERS`, else "Ubicación compartida") → `ensureClient` → the shared `ServiceBooking.bookService`. A pin outside the covered city sends `NON_COVERED_AREA` and completes the session before any of this runs.
- **Agent turn** (`chatBot/agent/`, `AgentTurn`): `AgentContextBuilder` assembles client (`name: null` for a placeholder — `ClientResolution.isPlaceholderClientName`), session `state`, active service, line facts and the last 40 messages → one bounded loop against the OpenAI Responses API (`OpenAIResponsesClient`, static prompt in `agent/prompts/agent.md`, one function tool `search_place` — offered only in `BOOKING` and never when the turn carries a GPS location — capped at `AGENT_MAX_TOOL_CALLS` tool calls, then a forced finalize) → `AgentValidator` (pure: place-id provenance, `serviceExists` rejects `set_place`/`set_comment`/`create_service` once a service exists, active-service checks gate `cancel_service`/`insist_service`/`add_service_note`; any rejection discards the whole output and the model is re-invoked once with the rejection reason) → `AgentExecutor` (applies accepted actions, **then books automatically** — design D1 — whenever the turn leaves a confirmed place with no service yet and no support escalation, via `ensureClient` + `ServiceBooking.bookService`, whether or not the model's output contained `create_service`; `cancel_service`/`insist_service` set `suppressReply`/`sessionEnded` so the `CANCELED`/`INSISTING` catalog message, not the model's own reply, is the customer's only confirmation) → reply sent through the existing `sendMessage` path, suppressed whenever the turn auto-booked or ended the session. `AgentTurn` owns every model/schema/validation failure itself (one `ERROR_WHILE_PROCESSING` message, `setStatus(SUPPORT)`) and never rethrows except `DiscardedTurnError` from the turn gate.
- **Place matching** (`Services/places/PlaceMatcher.ts` + `Repositories/PlaceSearchRepository`, design D5): `PlaceSearchRepository` loads `id, name, lat, lng, city_id` once and keeps an in-memory catalog (refreshed every 5 minutes, invalidated early by `PlaceController` on a store/delete) feeding the pure `PlaceMatcher` (normalization, stop/type/distinctive words, inverse-frequency weights, near-spelling equality, phrase/unique rules, reference extraction, non-place guard). `Store.findPlacesWithSuggestions` returns `{ candidates, hasStrongCandidate, reference, notAPlace }`; the `search_place` tool result carries `reference` (the customer's words left over after the matched place, which the agent stores as the comment) and `notAPlace` (the agent asks for the neighborhood or the location instead of offering candidates). The same cached catalog backs `PinPlaceResolver.resolve`'s haversine search via `getCatalog(cityId?)`, so there is one in-memory place catalog for both pin and text resolution. The `place_search_verdict` log carries `rule`, `candidateCount` and `notAPlace`.
- **Late notes** (`add_service_note`, design D6): once a service exists, `AgentValidator` rejects `set_place`/`set_comment`/`create_service`, and the agent instead emits `add_service_note`, applied through `ServiceRepository.appendComment` — an RTDB transaction that joins notes with " | " onto the existing comment (never replacing it) and stops silently once the bound (three notes, 240 characters total) is reached.
- **Re-book tickets** (`serviceActions/RebookTicketStore.ts` + `RebookService.ts`, design D13): `CancelPendingServicesJob` records an in-memory ticket (pickup place, comment, name, phone; 30-minute TTL) for every service it expires; `INSIST` with no active service consumes it — read-and-delete in one synchronous step, before the first `await`, so a double tap cannot double-book — and creates a replacement service. It links onto the current session when `TurnDispatcher`'s short-circuit already has one; otherwise (session-less, `chatBot` lines only) it creates one through `ChatBot`'s existing session-creation path so later agent turns have context. The new service is announced like any other (`functions`' `new` RTDB notification → `onNewService` → `SERVICE_CREATED`); nothing is sent from this module directly.
- **Session-less `CANCELED`** (design D13): on a line without `wpNotifications`, `WhatsAppClient.serviceChanged` gains a branch that announces `CANCELED`, when enabled, for a canceled service that has no session but belongs to this line — covering a cancel by the customer, by an operator, or by expiry alike — deduplicated by a bounded in-memory set of already-announced service ids (`announcedCanceledServiceIds`, capped at `MAX_ANNOUNCED_CANCELED_SERVICE_IDS`). With a session the existing branch still applies; on a `wpNotifications` line the event-driven notification handler already covers the session-less case, so `serviceChanged` keeps sending nothing there.
- Session state: `SessionStatuses` is `BOOKING | REQUESTING_SERVICE | SERVICE_IN_PROGRESS | COMPLETED | SUPPORT`; legacy per-step statuses are mapped to `BOOKING` on read. `chat_sessions.state` (JSONB) holds `pending_candidates` and `comment`, cleared on leaving `BOOKING`; a state document persisted with the retired `pending_pin`/`awaiting` fields (removed by design D4, the GPS pending-pin flow being fully deterministic now) still loads, the extra fields are just ignored.
- **Candidate resolution**: `CandidateListMessage` turns search results into a list `Interactive` whose body also carries the numbered candidate names (plus "Ninguno de estos") on both transports, attached only while the session is in `BOOKING` (design D6). The agent prompt treats `session.pending_candidates` as a hint, not a lock: a plain-text reply that doesn't match an ordinal, number, name or short confirmation for that list triggers a fresh `search_place` call in the same turn instead of re-asking about stale candidates, and the model may not name or confirm a place absent from `pending_candidates` or the current turn's results.
- Config: `OPENAI_API_KEY`, `OPENAI_MODEL` (default `gpt-5.6-luna`), `OPENAI_REASONING_EFFORT` (default `none`), `AGENT_MAX_TOOL_CALLS` (default 3), and the optional `PIN_NEAR_METERS` (200) / `PIN_FAR_METERS` (2000) pin-naming margins, all in `config.js`/`.env.example`; startup fails fast if `OPENAI_API_KEY` is missing while any line has `chatBot` enabled. The agent calls OpenAI directly from `api` over axios; `api` has no external HTTP dependency for chatbot intelligence.

### 1.4 Store Singleton (`src/Services/store/Store.ts`)
- Caches branches, WhatsApp clients, and settings so that the Socket/HTTP layers can read them without repeating DB calls.
- Emits hydrated data into memory upon app start (`store.getBranches()`, `store.getWpClients()` in `app.ts`).
- Acts as a central registry for downstream agents needing tenant-level configuration.
- Exposes `Store.isFeatureEnabled('vehicles.read_from_tables')` — the feature flag that gates reading vehicle data from Postgres tables vs. the legacy JSONB column. The flag is backed by the `settings` table and can be flipped live via `PUT /feature-flags/vehicles.read_from_tables`.

### 1.5 Driver-App Connect/Disconnect (`src/Api/Controllers/DriverAppController.ts`)
- `POST /driver-app/me/connect` is the single entry point for driver presence. It runs a five-step flow — check driver enabled → check vehicle enabled → check driver-vehicle link selectable → `ActiveVehicleAssignmentRepository.acquire` (SQL) → write `/online_drivers/{id}` to RTDB — all inside a single Sequelize transaction. Direct RTDB presence writes from the Android app are deprecated; the API now owns all writes to `/online_drivers`.
- `POST /driver-app/me/disconnect` idempotently deletes the assignment row and removes the RTDB presence node.
- **`ForceDisconnect` service** — internal helper called when an admin disables a vehicle or toggles `selectable=false` on an active link. It deletes the assignment, removes the RTDB node, and sends an FCM data payload `{ type: "force_disconnect", reason }` to the driver via the existing FCM path.
- **`AutoPromoteVehicle` service** — picks the most recently-linked eligible vehicle (`ORDER BY added_at DESC LIMIT 1`) and updates `drivers.selected_vehicle_id`; sets `NULL` if no eligible link exists. Called on `setSelectable=false` and on `vehicles.enabled=false` for every affected driver.

### 1.6 Outbound Delivery Ledger (`src/Repositories/OutboundDeliveryRepository.ts`)
- One row per outbound message attempt on the Official transport in `whatsapp_outbound_deliveries`: line, recipient, transport, message kind, provider message id (wamid), chat row id, status and per-status times (unix seconds), error, and pricing. Unique on `(wp_client_id, provider_message_id)`. Baileys sends are not recorded, and there is no retention.
- **No Sequelize model, on purpose**: outside production `Container.initialize` runs `sync({ alter: true })`, so without a model the migration stays the table's only definition. The repository runs raw SQL on the `Sequelize` instance given to its constructor (`Container.getOutboundDeliveryRepository()`).
- **Writes** (one statement each): `recordAccepted` (upsert; fills recipient, kind, chat row id and acceptance time, never status, error or pricing), `recordRefused` (plain insert, `failed`, no wamid) and `applyStatus` (upsert from a status event; creates the row if the event beat the send confirmation, or if there was none).
- **Status order**: `accepted` < `sent` < `failed` < `delivered` < `read`. The status only moves up, so arrival order and duplicates do not matter. Each status time and the failure code and title keep the first value received, whichever status wins.
- **Pricing**: the raw `pricing` object plus `billable`, `category` and `type`, written together from the highest-ranked event that carried pricing. No pricing means `billable` NULL (unknown), not free.
- **Where sends are recorded**: `OfficialClient.text()` (after the send promise is resolved or rejected) and `requestContactInfo()` (kind `ASK_FOR_PHONE_NUMBER`, no chat row). The kind is the catalog id on the message; `DEFAULT_MESSAGE` is a chatbot reply. An accepted response without a wamid records nothing. A failure is recorded only for a failed HTTP request, with the provider's code, else `http_<status>`, `timeout` or `network`.
- **A ledger failure cannot affect a send**: the writes are never awaited, and the helper keeps the whole write, repository resolution included, inside a `try/catch` that logs `error.message` only (Sequelize errors carry the SQL and its bindings). This matters because `app.ts` exits the process on an unhandled rejection.
- **Status events**: `MessageController.recordStatusEvents` takes `value.statuses` of a `messages` change. The webhook starts it without awaiting, before the `value.errors` and empty-`messages` checks, so inbound handling never waits for it and it never rejects. Events are written concurrently, each with its own `try/catch`. Events for an unconfigured line are dropped; events without an id, with a status other than `sent`/`delivered`/`read`/`failed`, or with an invalid timestamp (not a positive number) are ignored and logged without the recipient. Status events create no chat message, session or turn.
- **Report**: `GET /whatsapp/delivery-report?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` (`AdminChatController`, `requireAuth`). Both dates are required and inclusive, the end cannot precede the start, and the range is at most 92 days (400 otherwise). It returns `data.rows`, one per Bogotá day of `created_at`, line, transport and kind (`attempted`, `delivered` including read, `read`, `failed`, `pending` for neither delivered nor failed, and over delivered rows `billed` (billable), `free` (not billable) and `pricingUnknown` (unknown)), and `data.failures`, the rows in `failed` status counted by line, transport and error code, most frequent first.
- **Rows with no kind** (`messageKind: null`) come from status events that have no recorded send: messages sent before the ledger existed, a timed-out request that Meta did accept (it shows twice: one `timeout` failure plus one kindless row), a send whose ledger write failed or was lost in a restart, and possibly, on a coexistence line, messages sent from the phone's app.
- **Tests**: every spec that loads `OfficialClient` or `MessageController` mocks this repository at file level, so no unit test can write to a database.

## 2. Background Jobs (`src/Jobs`)

| Job | File | Purpose | Trigger |
| --- | --- | --- | --- |
| RemoveConnectedDrivers | `RemoveConnectedDrivers.ts` | Clears lingering driver sessions to prevent ghost availability. | Cron via `node-cron` in `Schedule.ts`.
| CloseSessionsJob | `CloseSessionsJob.ts` | Auto-closes stale chat sessions and notifies admins. | Cron.
| PopulateMetrics | `PopulateMetrics.ts` | Aggregates usage metrics into analytics tables or Firebase. | Cron / manual.
| SetDynamicMinFeeJob | `SetDynamicMinFeeJob.ts` | Adjusts minimum ride fee based on demand windows. | Cron.
| SetDynamicMultiplierFeeJob | `SetDynamicMultiplierFeeJob.ts` | Maintains surge multipliers per branch. | Cron.
| CancelPendingServicesJob | `CancelPendingServicesJob.ts` | Auto-cancels pending services older than 15 minutes to prevent stale ride requests. | Cron (every 5 minutes).
| RemoveConnectedDrivers | `RemoveConnectedDrivers.ts` | Runs both as scheduled task and callable helper for incident response. | Cron + manual.

`Schedule.ts` exports the cron definitions that wire these jobs to `node-cron`. Each job usually coordinates with repositories (`SessionRepository`, `DriverRepository`, etc.) and may enqueue notifications through WhatsApp or Firebase.

**RemoveConnectedDrivers sweep cadence**: its `setInterval` is driven by `PRESENCE_SWEEP_INTERVAL_MS` (default 60000 ms), not `DISCONNECT_TIMEOUT`. It evicts any `online_drivers/{id}` whose `last_seen_at` is older than `DRIVER_STALE_SECONDS` (default 180s), releasing the vehicle mutex silently (no FCM). Rollout guard: after deploying this fix, keep `DRIVER_STALE_SECONDS` high (e.g. 86400) until the driver-app heartbeat release is adopted, then lower it to 180.

**Presence rollout runbook** (`fix-driver-presence-realtime`, production is PM2-managed — see `ecosystem.config.example.js`; env vars, including the rollout-guard starting value `DRIVER_STALE_SECONDS=86400`, live in the `.env` file at the PM2 `cwd`, not in the ecosystem file):
1. Deploy `api` (this fix: heartbeat endpoint, units fix, silent eviction, sweep interval) with `DRIVER_STALE_SECONDS=86400` in the `.env` file at the PM2 `cwd` (the app root).
2. Ship the `admin` `DriverMap.vue` fix — independent of the driver app, can go out any time.
3. Release the driver-app build with the location heartbeat, then raise `DRIVER_MIN_VERSION_CODE` (served as `versionPolicy.driver.minVersionCode`). This gate is enforced **at connect time only** (`precheckDriverConnectEligibility`) — drivers already connected on an old build keep a frozen marker until their next reconnect, which is exactly why step 1's high threshold must stay in place until adoption is confirmed.
4. Once adoption is confirmed, lower `DRIVER_STALE_SECONDS` to 180 (steady state) in that same `.env` file.

Rollback: raising `DRIVER_STALE_SECONDS` back up disables eviction; the heartbeat endpoint is harmless with no callers; the admin fix is standalone and needs no rollback coordination.

## 3. Queue Workers (`src/Services/queue`)

- Built on BullMQ (`bullmq` dependency) for Redis-backed background processing.
- Typical queues: message delivery retries, Firebase notifications, large polygon/KML imports, and heavy reporting tasks.
- Workers pull helpers from `/src/Helpers` (file I/O, date utilities) and persist transactional data via Sequelize models in `/src/Models`.
- Configure new workers by extending the base queue service and registering them inside the container so they share logging and configuration.

## 4. Data / Persistence Agents

### 4.1 Sequelize Layer (`src/Database`)
- `sequelize.ts` exports the configured Sequelize instance (PostgreSQL driver). Migration files live under `Database/Migrations` while seeders reflect initial data loads.
- Models under `/src/Models` adhere to interfaces in `/src/Interfaces`, ensuring that services stay strongly typed.
- **Vehicle tables** (added in `extract-vehicles-table`):
  - `vehicles` — master vehicle registry; `plate` has a unique index and is immutable after creation.
  - `driver_vehicles` — many-to-many join between drivers and vehicles with a per-link `selectable` boolean flag.
  - `active_vehicle_assignments` — enforces a one-driver-per-vehicle mutex; `vehicle_id` is the PK and `driver_id` has a separate unique constraint, so attempting to acquire an already-held assignment raises a named unique-constraint error that callers inspect to distinguish `vehicle_in_use` from `driver_already_connected`.

### 4.2 Repositories (`src/Repositories`)
- Each repository (`ClientRepository`, `PlaceRepository`, etc.) acts as an internal API for queries. Services never hit Sequelize directly; they request data through repositories so that caching, eager-loading, and auditing are centralized.
- `VehicleRepository` — `findByNormalizedPlate`, `findById`, `create`, `update`, `setEnabled`, `search`, `findWithLinkedDrivers`, and `findOrCreateByPlate` (uses `SELECT … FOR UPDATE` inside a transaction).
- `DriverVehicleRepository` — `listForDriver`, `link`, `setSelectable`, `findEligibleForDriver`, `findMostRecentEligible`.
- `ActiveVehicleAssignmentRepository` — `acquire`, `releaseByDriver`, `releaseByVehicle`, `findByDriver`, `findByVehicle`.

### 4.3 Scratch Database (migrations and raw SQL)
Try migration `up`/`down` and raw SQL semantics on a scratch database, never on the dev one. An environment variable cannot redirect the API's commands (`config.js` loads `.env` with `override: true`), so the scratch URL is always passed explicitly. The dev database receives schema changes only through `npm run migrate:sql:development`.
1. Check that dev has no pending migration other than the one being written (`npx sequelize-cli db:migrate:status --env development`), then, from `dock/`, create the scratch database with the dev schema and migration history (this only reads from dev):
   ```bash
   docker compose exec postgres sh -lc 'createdb -U "$POSTGRES_USER" gorda_scratch \
     && pg_dump -U "$POSTGRES_USER" --schema-only "$POSTGRES_DB" | psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" gorda_scratch \
     && pg_dump -U "$POSTGRES_USER" --data-only --table="\"SequelizeMeta\"" "$POSTGRES_DB" | psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" gorda_scratch'
   ```
   The shell has no `pipefail`: confirm that `"SequelizeMeta"` has the same row count in both databases.
2. Build the scratch URL from the dev `DATABASE_URL` by replacing only the database name. Do not print it.
3. Migrate only with `npx sequelize-cli db:migrate --url "<scratch-url>"` (and `db:migrate:undo --url ...`), and check that the "Parsed url" line names the scratch database. Never use `npm run migrate:sql:development` for it: that always resolves to dev.
4. Exercise repository SQL from a throwaway script that builds `new Sequelize(scratchUrl)`, asserts that `SELECT current_database()` returns the scratch database before any write, and passes that instance to the repository.
5. Drop the scratch database with `dropdb` when done.

## 5. Notification Agents

### 5.1 Firebase Service (`src/Services/firebase`)
- Pushes FCM notifications for drivers and admins using `firebase-admin` credentials from `firebaseAccount.json`.
- Works with `NotificationController` to broadcast alerts triggered by HTTP calls or background jobs.

### 5.2 WhatsApp Notification Service
- Reuses the WhatsApp client agent but exposes helper methods (see `WpNotificationRepository` and `Services/whatsapp`) that translate domain events into WhatsApp templates or plain text.

## 6. Internationalization Layer

- Locale assets live under `src/Locales` with `locale.js` wiring the `i18n` module.
- `Locale.getInstance()` is invoked at bootstrap so every agent can call translation helpers without reconfiguration.

## 7. Operational Checklist

**Local development**: `api` runs inside Docker Compose. After finishing a change, restart the container from `dock/` so the running instance picks it up and the local stack stays functional:
```bash
docker compose restart api
```

1. **Bootstrap**: confirm `node -v` >= 20.19 (Baileys 7.x's ESM floor; the app also fails fast at boot below it), then `npm run build` followed by `npm run serve` (or PM2 using `ecosystem.config.example.js`). Ensure environment variables, Firebase credentials, and SSL certs (`src/Helpers/SSL.ts`) are available.
2. **Monitoring**: Sentry DSN configured; check Socket.IO logs for WhatsApp reconnect loops.
3. **Scaling WhatsApp Clients**: Add rows through the admin panel or seeders; the `Store` hot-reloads clients and `app.ts` instantiates a `WhatsAppClient` per tenant.
4. **Queue Health**: Inspect BullMQ dashboard (if configured) or Redis metrics, especially before marketing campaigns.
5. **Backups**: Keep current dumps of PostgreSQL (migrations + data) and Firebase service accounts. Rotate SSL certificates referenced in `config.APP_DOMAIN`.

## 8. Code Style Guidelines

- **Comments**: Avoid unnecessary comments. Code should be self-explanatory through clear naming and structure.
- **Necessary Comments**: When comments are needed (complex business logic, non-obvious behavior, or API quirks), write them in English.
- **Language**: All code, variable names, function names, and documentation must be in English for consistency across the codebase.
- **Documentation & Plans**: All planning documents, technical specifications, and implementation plans must be written in English and stored in the `/docs` directory. Plans should include problem description, proposed solution, implementation steps, test cases, and rollback procedures.
- **Changelog**: When a change (OpenSpec or otherwise) affecting `api` is completed, add a short entry to `CHANGELOG.md` under `## [Unreleased]`, matching the file's current Keep a Changelog format — never add a new version heading.

## 9. Adding a New Agent

1. Define the responsibility and data flow (HTTP, queue, cron, or helper).
2. Create a service module under `src/Services/<agent>` with clear interfaces.
3. Register any scheduled tasks in `src/Jobs/Schedule.ts` and expose configuration through `Store` if tenant-specific.
4. Update this `agents.md` file outlining the new agent’s trigger, dependencies, and failure modes.

Keeping agents loosely coupled (controllers → services → repositories) makes migrations, scaling, and debugging significantly easier. Always document how new agents are started, monitored, and stopped so the on-call team can respond quickly.
