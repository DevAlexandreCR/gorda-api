const path = require("path")
require('dotenv').config({ path: path.join(process.cwd(), '.env'), override: true })

module.exports = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  HOST: process.env.HOST || 'localhost',
  PORT: process.env.PORT || 3000,
  APP_DOMAIN: process.env.APP_DOMAIN || 'localhost',
  APP_NAME: process.env.APP_NAME || 'Gorda',
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || 'gorda-driver',
  FIREBASE_DATABASE_URL: process.env.FIREBASE_DATABASE_URL || 'http://localhost:9000',
  AUTHENTICATION_EMULATOR_HOST: process.env.AUTHENTICATION_EMULATOR_HOST || 'http://localhost:9099',
  DATABASE_EMULATOR_HOST: process.env.DATABASE_EMULATOR_HOST || 'localhost',
  DATABASE_EMULATOR_PORT: process.env.DATABASE_EMULATOR_PORT || 9000,
  FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST || 'localhost:8080',
  STORAGE_EMULATOR_HOST: process.env.STORAGE_EMULATOR_HOST || 'http://localhost:9199',
  DEFAULT_CLIENT_PHOTO_URL: process.env.DEFAULT_CLIENT_PHOTO_URL || 'http://localhost',
  PQR_NUMBER: process.env.PQR_NUMBER || '+573000000000',
  SENTRY_DSN: process.env.SENTRY_DSN || 'https://12f48cf123d54e30ace09a12359f4b48@o13012345.ingest.sentry.io/123456',
  CANCEL_TIMEOUT: process.env.CANCEL_TIMEOUT || 480000,
  DISCONNECT_TIMEOUT: process.env.DISCONNECT_TIMEOUT || 900000,
  ABANDONED_SESSIONS_TIMEOUT: process.env.ABANDONED_SESSIONS_TIMEOUT || 1800000,
  GORDA_API_FUNCTIONS: process.env.GORDA_API_FUNCTIONS || 'http://127.0.0.1:5001/gorda-driver/us-central1/api',
  // Chatbot inbound buffering delay (conversation-turn debounce).
  CHATBOT_DEBOUNCE_MS: Number.parseInt(process.env.CHATBOT_DEBOUNCE_MS || '5000', 10) || 5000,
  ARCHIVE_CHAT_TIMEOUT: process.env.ARCHIVE_CHAT_TIMEOUT || 2000,
  INBOUND_MESSAGE_MAX_AGE_MINUTES: process.env.INBOUND_MESSAGE_MAX_AGE_MINUTES || 1440,
  INBOUND_MESSAGE_DEDUP_TTL_SECONDS: process.env.INBOUND_MESSAGE_DEDUP_TTL_SECONDS || 259200,
  INBOUND_MESSAGE_METRICS_FLUSH_SECONDS: process.env.INBOUND_MESSAGE_METRICS_FLUSH_SECONDS || 60,
  IGNORED_INBOUND_AUDIT_RETENTION_DAYS: process.env.IGNORED_INBOUND_AUDIT_RETENTION_DAYS || 14,
  WAPI_TOKEN: process.env.WAPI_TOKEN || '',
  WAPI_URL: process.env.WAPI_URL || 'https://graph.facebook.com/v20.0/',
  META_APP_ID: process.env.META_APP_ID || '',
  META_APP_SECRET: process.env.META_APP_SECRET || '',
  META_GRAPH_API_VERSION: process.env.META_GRAPH_API_VERSION || 'v23.0',
  GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS || '/tmp/firebaseAccount.json',
  REDIS_HOST: process.env.REDIS_HOST || 'localhost',
  REDIS_PORT: process.env.REDIS_PORT || 6379,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  OPENAI_MODEL: process.env.OPENAI_MODEL || 'gpt-5.6-luna',
  OPENAI_REASONING_EFFORT: process.env.OPENAI_REASONING_EFFORT || 'none',
  AGENT_MAX_TOOL_CALLS: Number.parseInt(process.env.AGENT_MAX_TOOL_CALLS || '3', 10) || 3,
  // Pin-naming margins for PinPlaceResolver (meters from the nearest catalog place).
  PIN_NEAR_METERS: Number.parseInt(process.env.PIN_NEAR_METERS || '200', 10) || 200,
  PIN_FAR_METERS: Number.parseInt(process.env.PIN_FAR_METERS || '2000', 10) || 2000,
  DATABASE_URL: process.env.DATABASE_URL || 'postgres://user:password@localhost:5432/gorda',
  SERVER_API_KEY: process.env.SERVER_API_KEY,
  SERVER_API_PREVIOUS_KEY: process.env.SERVER_API_PREVIOUS_KEY,
  LEGACY_ADMIN_API_KEY: process.env.LEGACY_ADMIN_API_KEY,
  CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS || '',
  ADMIN_MIN_VERSION: process.env.ADMIN_MIN_VERSION || '2.0.0',
  DRIVER_MIN_VERSION_CODE: Number.parseInt(process.env.DRIVER_MIN_VERSION_CODE || '72', 10) || 72,
  DRIVER_STALE_SECONDS: Number.parseInt(process.env.DRIVER_STALE_SECONDS || '180', 10) || 180,
  // Drives RemoveConnectedDrivers' sweep cadence — decoupled from DISCONNECT_TIMEOUT
  // (900000 ms), which is too coarse for a 180s DRIVER_STALE_SECONDS threshold.
  // Rollout guard: deploy with DRIVER_STALE_SECONDS high (e.g. 86400) until the
  // driver-app heartbeat release is adopted, then lower it to 180.
  PRESENCE_SWEEP_INTERVAL_MS: Number.parseInt(process.env.PRESENCE_SWEEP_INTERVAL_MS || '60000', 10) || 60000
}
