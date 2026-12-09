#!/usr/bin/env bash
set -Eeuo pipefail

main() {
  usage() {
    printf 'Usage: %s <40-char-git-sha>|--check\n' "$0" >&2
    exit 1
  }

  log() {
    local line
    printf -v line '[%s] %s' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
    printf '%s\n' "$line"
    printf '%s\n' "$line" >>"$LOG_FILE"
  }

  on_err() {
    local exit_code=$?
    trap - ERR
    printf 'Deploy failed (exit %s).\n' "$exit_code" >&2
    if [[ -n "$prev_sha" ]]; then
      printf 'Code-only rollback (keep the current database schema):\n' >&2
      printf 'cd %q && git fetch -q --no-tags origin %q && git checkout -q -f -B master %q && npm ci --include=dev --no-audit --no-fund && npm run build && sudo -n -H -u %q -- %q reload %q\n' \
        "$API_DIR" "$prev_sha" "$prev_sha" "$PM2_USER" "$PM2_BIN" "$PM2_APP" >&2
    fi
    exit "$exit_code"
  }

  ensure_node() {
    if ! command -v node >/dev/null 2>&1 && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
      # shellcheck source=/dev/null
      source "$HOME/.nvm/nvm.sh"
    fi
    command -v node >/dev/null 2>&1 || return 1

    local version
    version="$(node -p 'process.versions.node')" || return 1
    [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 1
    (( BASH_REMATCH[1] > 20 || (BASH_REMATCH[1] == 20 && BASH_REMATCH[2] >= 19) ))
  }

  pm2_as_owner() {
    sudo -n -H -u "$PM2_USER" -- "$PM2_BIN" "$@"
  }

  foreign_build_dir() {
    local dir="$1"
    [[ -d "$dir" ]] || return 0
    find "$dir" -mindepth 1 -type d ! -user "$(id -un)" -print -quit
  }

  clean_foreign_build_files() {
    # tsc cannot overwrite a file the running (root) process rewrote as
    # another owner, but this user owns every directory under build/ and can
    # unlink the file itself.
    [[ -d build ]] || return 0

    local dir
    dir="$(foreign_build_dir build)"
    if [[ -n "$dir" ]]; then
      printf 'Directory not owned by %s under build/: %s\n' "$(id -un)" "$dir" >&2
      printf 'Fix: sudo chown -R %s: %s\n' "$(id -un)" "$dir" >&2
      return 1
    fi

    local removed
    removed="$(find build -mindepth 1 -type f ! -user "$(id -un)" -print -delete | wc -l | tr -d ' ')"
    if (( removed > 0 )); then
      log "Removed $removed build file(s) not owned by $(id -un)"
    fi
    return 0
  }

  preflight() {
    local failures=() bin action
    for bin in git npm jq curl flock sudo; do
      command -v "$bin" >/dev/null 2>&1 || failures+=("$bin not found on PATH")
    done

    ensure_node || failures+=("Node.js >= 20.19.0 required (found $(node -v 2>/dev/null || printf unavailable))")
    if ! git -C "$API_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      failures+=("$API_DIR is not a Git checkout")
    elif ! GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10' \
      git -C "$API_DIR" ls-remote -q --exit-code origin HEAD >/dev/null 2>&1; then
      failures+=("cannot reach origin from $API_DIR")
    fi

    for action in reload jlist; do
      local args=("$action")
      if [[ "$action" == reload ]]; then args+=("$PM2_APP"); fi
      sudo -n -l -u "$PM2_USER" -- "$PM2_BIN" "${args[@]}" >/dev/null 2>&1 ||
        failures+=("sudoers must allow $PM2_BIN ${args[*]} as $PM2_USER")
    done

    [[ -x "$PM2_BIN" ]] || failures+=("PM2 binary is not executable: $PM2_BIN")
    [[ -f "$API_DIR/.env" && -r "$API_DIR/.env" ]] || failures+=("missing or unreadable $API_DIR/.env")
    [[ -d "$LOG_DIR" && -w "$LOG_DIR" && -x "$LOG_DIR" ]] || failures+=("log directory not writable: $LOG_DIR")
    if [[ -e "$LOG_FILE" && ! -w "$LOG_FILE" ]]; then failures+=("log file not writable: $LOG_FILE"); fi
    [[ -f "$LOCK_FILE" && -w "$LOCK_FILE" ]] || failures+=("lock file not writable: $LOCK_FILE")

    local foreign_dir
    foreign_dir="$(foreign_build_dir "$API_DIR/build")"
    [[ -z "$foreign_dir" ]] ||
      failures+=("directory not owned by $(id -un) under $API_DIR/build: $foreign_dir (fix: sudo chown -R $(id -un): $foreign_dir)")

    if (( ${#failures[@]} > 0 )); then
      printf 'preflight: %s\n' "${failures[@]}" >&2
      return 1
    fi
  }

  wait_for_health() {
    local attempt code
    for ((attempt = 1; attempt <= HEALTH_RETRIES; attempt++)); do
      if code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 5 "$HEALTH_URL")" && [[ "$code" == 200 ]]; then
        log "HTTP health check passed after $attempt attempt(s)"
        return
      fi
      if (( attempt < HEALTH_RETRIES )); then sleep "$HEALTH_SLEEP"; fi
    done

    printf 'Health check failed after %s attempts.\n' "$HEALTH_RETRIES" >&2
    if [[ -r "$PM2_ERROR_LOG" ]]; then
      tail -n 40 "$PM2_ERROR_LOG" >&2 || true
    else
      printf 'PM2 error log is unreadable: %s\n' "$PM2_ERROR_LOG" >&2
    fi
    return 1
  }

  [[ $# -eq 1 ]] || usage
  local target_sha="$1"
  [[ "$target_sha" == --check || "$target_sha" =~ ^[0-9a-f]{40}$ ]] || usage
  if (( EUID == 0 )); then
    printf 'Refusing to run as root. Run as the deploy user.\n' >&2
    exit 1
  fi

  local API_DIR="${API_DIR:-/var/www/gorda/api}"
  local PM2_BIN="${PM2_BIN:-/usr/bin/pm2}"
  local PM2_APP="${PM2_APP:-wp-api}"
  local PM2_USER="${PM2_USER:-root}"
  local HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:${PORT:-3000}/health}"
  local HEALTH_RETRIES="${HEALTH_RETRIES:-15}"
  local HEALTH_SLEEP="${HEALTH_SLEEP:-2}"
  local LOG_DIR="${LOG_DIR:-/var/log/gorda-deploy}"
  local LOG_FILE="$LOG_DIR/api.log"
  local LOCK_FILE="${LOCK_FILE:-/run/lock/gorda-deploy-api.lock}"
  local PM2_ERROR_LOG="${PM2_ERROR_LOG:-$API_DIR/logs/err.log}"
  local prev_sha=''

  preflight
  if [[ "$target_sha" == --check ]]; then
    printf 'Preflight passed.\n'
    return
  fi

  local lock_fd
  exec {lock_fd}>>"$LOCK_FILE"
  if ! flock -w 60 "$lock_fd"; then
    printf 'Could not acquire deploy lock within 60 seconds: %s\n' "$LOCK_FILE" >&2
    exit 1
  fi
  trap on_err ERR

  cd "$API_DIR"
  prev_sha="$(git rev-parse HEAD)"
  export GIT_TERMINAL_PROMPT=0
  git fetch -q --no-tags origin "$target_sha"
  git checkout -q -f -B master "$target_sha"
  log "Checked out $target_sha (was $prev_sha)"

  npm ci --include=dev --no-audit --no-fund
  clean_foreign_build_files
  npm run build
  npm run migrate:sql:production
  pm2_as_owner reload "$PM2_APP"

  wait_for_health
  if ! pm2_as_owner jlist | jq -e --arg app "$PM2_APP" \
    'any(.[]; .name == $app and .pm2_env.status == "online")' >/dev/null; then
    printf 'PM2 app %s is not online.\n' "$PM2_APP" >&2
    false
  fi
  log "Deploy complete: $target_sha"
}

main "$@"
