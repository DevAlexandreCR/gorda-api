# Deploy the Gorda API from GitHub Actions

A green push to `master` deploys the API after CI verifies the target commit. Run
**Deploy** manually from `master` to deploy a specific commit from its history.
Leave the SHA blank to deploy the current `master` commit. The workflow loads
the deploy script from that SHA. The VPS installs, builds and applies pending
Sequelize migrations before reloading `wp-api`. It then checks HTTP 200 on
`/health` and confirms the PM2 process is online.

## 0. Record the VPS settings

A VPS administrator should record these values before configuring the workflow.

| Setting | How to verify it |
| --- | --- |
| `PM2_USER` | Find the owner of the PM2 daemon that manages `wp-api`. |
| `API_DIR` | Run `pm2 describe wp-api` as that user and record its working directory. Check that the checkout's `origin` points to the API repository. The default is `/var/www/gorda/api`. |
| `PORT` | Read `PORT` in the checkout's `.env` without copying the full file. The API defaults to `3000`. |
| `PM2_BIN` | Record the absolute PM2 executable path. Use a system installation and confirm Node.js is at least `20.19.0` under both the deploy and PM2 users. |
| `PM2_ERROR_LOG` | Record the error log path from `pm2 describe wp-api`. |
| SSH host and port | Obtain the server host public key and port from the VPS administrator through a trusted channel. |

## 1. Provision the deploy user

1. Create the unprivileged `deploy` account and give it ownership of the API
   checkout. The PM2 user needs access to the application and writable runtime
   storage. Preserve the checkout's `.env`, `storage/` and Firebase credential
   paths and permissions.
2. Install Git, curl, jq, util-linux (`flock`), sudo, Node.js and npm.
3. Create an SSH key for Actions and add its public half to the deploy user's
   `~/.ssh/authorized_keys` with the `restrict` option. Create a separate
   read-only GitHub deploy key for this VPS checkout. Configure `origin` to
   use it via the deploy user's `~/.ssh/config` and pin GitHub's SSH host key
   in that user's known hosts.
4. Provision logging and recreate the lock file after reboot using
   `/etc/tmpfiles.d/gorda-deploy-api.conf`. Keep the same lock file for manual
   and automated runs.

   ```text
   d /var/log/gorda-deploy 0750 deploy deploy -
   f /run/lock/gorda-deploy-api.lock 0660 deploy deploy -
   ```

   ```bash
   sudo systemd-tmpfiles --create /etc/tmpfiles.d/gorda-deploy-api.conf
   ```

5. Use `visudo -f /etc/sudoers.d/gorda-api-deploy` to authorize only the two
   actions needed by the script. Replace `root` with the recorded PM2 user and
   `/usr/bin/pm2` with the recorded binary path when different.

   ```sudoers
   deploy ALL=(root) NOPASSWD: /usr/bin/pm2 reload wp-api, /usr/bin/pm2 jlist
   ```

6. Record server-side overrides in the deploy user's
   `~/.config/gorda-deploy/api.env`. Use shell assignments and restrict access
   to the deploy user. The SSH workflow reads this file. Grant the deploy user
   read access to the PM2 error log for failure diagnostics.

   ```bash
   PM2_USER=root
   PM2_BIN=/usr/bin/pm2
   PORT=3000
   PM2_ERROR_LOG=/var/www/gorda/api/logs/err.log
   ```

## 2. Verify the deployment on the VPS

Land the CI workflow first. Provision the server before enabling automatic
deployment. The first verified target needs both the script and the health
route. Run the following on the VPS as the deploy user from the API working
directory, with the target SHA substituted. The check-only mode validates
prerequisites without changing the checkout.

```bash
set -a
source "$HOME/.config/gorda-deploy/api.env"
set +a
export API_DIR="$PWD"
bash scripts/deploy/deploy.sh --check
bash scripts/deploy/deploy.sh '<40-character-master-sha>'
curl -fsS "http://127.0.0.1:$PORT/health"
```

## 3. Configure GitHub

In the API repository, create an environment called `production` restricted to
`master`. Require the `CI / test` check in the branch protection rule. Add the
following to the environment.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `DEPLOY_HOST` | The VPS DNS name or address |
| Secret | `DEPLOY_USER` | The VPS account `deploy` |
| Secret | `DEPLOY_SSH_KEY` | The multiline private key for the Actions-to-VPS connection |
| Secret | `SSH_KNOWN_HOSTS` | The independently verified OpenSSH known-hosts entry, using `[host]:port` for a custom port |
| Variable | `DEPLOY_PORT` | The SSH port, default `22` |
| Variable | `API_DIR` | The PM2 working directory if different from `/var/www/gorda/api` |

## Admin authentication rollout

Set `META_APP_ID`, `META_APP_SECRET` and `META_GRAPH_API_VERSION` in the VPS
`.env`. The API exchanges the Embedded Signup code and registers the webhook
with Meta. The browser receives only phone metadata.

For the first deployment, `LEGACY_ADMIN_API_KEY` can preserve access for the
previous Admin build. Remove it once Hosting serves the Firebase-token build.
To rotate `SERVER_API_KEY` without interrupting Functions, temporarily keep the
old value as `SERVER_API_PREVIOUS_KEY`, deploy Functions with the new key, then
remove the previous key and reload the API. Do not roll back to an Admin build
that embeds either credential.

## Troubleshooting: `TS5033 … EACCES` under `build/`

`tsc` fails with `error TS5033: Could not write file '.../build/...': EACCES`
when a file under `build/` is owned by another user — typically `root`, if the
running PM2 process (root-owned) itself wrote there at some point. The deploy
script now removes such files on its own before compiling (`clean_foreign_build_files`,
right before `npm run build`): it deletes any regular file under `build/` not
owned by the deploy user and logs how many it removed, so a routine deploy
recovers without manual intervention.

The deploy that first ships this fix can still fail once: if the old process
writes a root-owned file again between the cleanup step and the PM2 reload
that replaces it, that one file is left behind — the *next* deploy's cleanup
removes it.

If a whole **directory** under `build/` (not just a file) is foreign-owned,
the script fails fast instead of trying to delete into it, since files inside
a directory you don't own can't be unlinked. The error names the directory;
fix it manually on the VPS as a user who can, e.g.:

```bash
sudo chown -R deploy: /var/www/gorda/api/build/<reported-path>
```

then re-run the deploy.

## 4. Roll back

From **Actions → Deploy → Run workflow**, select `master` and enter the last
known-good deployed SHA. Review the CI and deploy results and verify the health
response. Run the workflow again with an empty SHA to return to the current
`master` head when it is safe.

For an emergency code-only rollback, use the command printed by the failed
deploy or restore the earlier code manually under the deploy lock. Treat
commits from before the deployment script and health route as manual recovery
targets. Check process status and application behavior after recovery.

- A code rollback leaves the current database schema in place. Check that the
  older code works with it. Use a separately managed database backup if data
  or schema recovery is required.
- The deploy script has no automatic backup step.
- Reloading the single PM2 process briefly drops WhatsApp sockets and
  in-flight requests. Clients reconnect when the process comes back.

## Trust boundary

The deploy user can run application and migration code and read the credentials
already needed by that code. The two sudoers entries limit the PM2 commands it
can invoke. A deploy that reloads a root-owned PM2 process can still execute the
deployed application as root. Use a dedicated non-root PM2 owner where
possible. Treat write access to `master`, the deploy SSH key and mutable PM2
binaries as production access. Keep the PM2 binary and installation owned by
the system administrator. Rotate the Actions and GitHub checkout keys
independently. Server configuration and WhatsApp sessions stay on the VPS.
