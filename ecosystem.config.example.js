// Env vars are loaded by the app itself from `<cwd>/.env` (see config.js), with
// override enabled, so no `env` block is needed here. See `.env.example` for the
// full variable list. After editing `.env`, a plain `pm2 restart wp-api` is
// enough since the app re-reads the file at boot.
// Requires Node >= 20.19.0 (Baileys 7.x is ESM-only, loaded via require(esm));
// the app fails fast at boot below that floor. Confirm `node -v` under the
// PM2 user before starting/restarting this process.
module.exports = {
  apps: [{
    name: 'wp-api',
    script: 'build/src/app.js',
    cwd: '/path/to/wp-api',
    watch: false,
    instances: 1,
    cron_restart: '0 10 * * *',
    wait_ready: true
  }]
}
