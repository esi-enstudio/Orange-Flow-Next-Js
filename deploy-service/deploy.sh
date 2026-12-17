#!/usr/bin/env bash
# deploy.sh — Deployment script run inside the deploy-service container.
#
# The container has:
#   - docker socket  -> restart backend container
#   - nsenter        -> run commands in the HOST namespace (systemd, host node/npm)
#   - /project mount -> host project dir at /opt/Orange-Flow-Next-Js
#
# Emits step markers that server.js parses for real-time progress:
#   [DEPLOY_STEP:<step_name>]
#   [DEPLOY_COMPLETE]
#   [DEPLOY_FAILED:<reason>]
#
set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/project}"            # path inside container
HOST_PROJECT_DIR="${HOST_PROJECT_DIR:-/opt/Orange-Flow-Next-Js}"  # path on host (same mount)
STATE_DIR="${DEPLOY_STATE_DIR:-/app/state}"

STATUS_FILE="$STATE_DIR/status.json"
LOCK_FILE="$STATE_DIR/deploy.lock"
START_TIME=$(date +%s)

# Run a command in the REAL host namespace.
#
# IMPORTANT: `nsenter -t 1` run directly in this container targets the
# CONTAINER'S OWN PID 1 (its mount namespace), so it only sees the container
# filesystem — NOT the host. It can never see /opt/Orange-Flow-Next-Js or the
# host's systemd services.
#
# The reliable way to reach the host is via the mounted docker socket: spawn a
# throwaway container with `--pid=host --privileged` and nsenter host PID 1
# from there. This gives real access to host systemd/systemctl.
host() {
  docker run --rm --pid=host --privileged --net=none \
    --entrypoint nsenter alpine -t 1 -m -u -i -n -- "$@"
}

# Same as host() but for the systemd `systemctl` subcommand specifically.
host_systemctl() {
  host systemctl "$@"
}

# Run `docker compose` against the project.
#
# The deploy-service image installs `docker-cli` only — it does NOT ship the
# compose plugin. Calling `docker compose ...` inside this container therefore
# fails with "unknown shorthand flag: 'f' in -f" (the CLI parses -f as a
# top-level flag). The host has compose installed, so fall back to running the
# host binary through host(), which already nsenter's into the host namespace.
compose() {
  # Always include docker-compose.override.yml: the production frontend command
  # lives there, so omitting it would apply the base command instead.
  if docker compose version >/dev/null 2>&1; then
    docker compose -f "$PROJECT_DIR/docker-compose.yml" -f "$PROJECT_DIR/docker-compose.override.yml" "$@"
  else
    host docker compose -f "$HOST_PROJECT_DIR/docker-compose.yml" -f "$HOST_PROJECT_DIR/docker-compose.override.yml" "$@"
  fi
}

LAST_STATUS_STATE="none"
write_status() {
  local state="$1" exit_code="${2:-0}" message="${3:-}"
  cat > "$STATUS_FILE" <<EOF
{"state":"${state}","exit_code":${exit_code},"message":"${message}","timestamp":"$(date -Iseconds)"}
EOF
  LAST_STATUS_STATE="$state"
}

elapsed() {
  local now=$(date +%s)
  local diff=$((now - START_TIME))
  local min=$((diff / 60))
  local sec=$((diff % 60))
  if [ "$min" -gt 0 ]; then
    echo "${min}m ${sec}s"
  else
    echo "${sec}s"
  fi
}

# Single-instance lock
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[DEPLOY_FAILED:another_deploy_in_progress]"
  exit 1
fi

# Cleanup trap. Only fills in a generic failure if the script was still
# "running" — every explicit `write_status "failed" ...` before an exit carries
# a specific, actionable reason, and the trap must not overwrite it.
trap 'if [ "$LAST_STATUS_STATE" = "running" ]; then write_status "failed" $? "Deploy interrupted"; echo "[DEPLOY_FAILED: interrupted]" >&2; fi' EXIT

write_status "running" 0 "Deploy started"
echo "========================================================================"
echo "  Orange Flow Deploy (via deploy-service container)"
echo "  Host project : $HOST_PROJECT_DIR"
echo "  Started      : $(date)"
echo "========================================================================"

# ── Step 1: Capture a restore point of the current (known-good) state ──────
# This runs BEFORE the pull, so the snapshot records the code that is working
# right now. If the incoming commits break the system, this is the snapshot the
# user rolls back to.
#
# Set SKIP_RESTORE_POINT=1 to bypass (e.g. a hotfix deploy that must not be
# blocked by a failing database).
echo ""
echo "[DEPLOY_STEP:restore_point]"
echo "==> [0/4] Capturing a restore point of the current state"

SNAPSHOT_SCRIPT="$PROJECT_DIR/deploy-service/snapshot.sh"
if [ "${SKIP_RESTORE_POINT:-0}" = "1" ]; then
  echo "    SKIPPED (SKIP_RESTORE_POINT=1)"
elif [ ! -f "$SNAPSHOT_SCRIPT" ]; then
  echo "    snapshot.sh not found at $SNAPSHOT_SCRIPT — skipping" >&2
elif bash "$SNAPSHOT_SCRIPT" "Before deploy at $(date -Iseconds)" manual; then
  echo "==> Restore point captured"
else
  # Aborting here is deliberate. A deploy with no way back is exactly the
  # failure mode restore points exist to prevent, and a database that cannot be
  # dumped would very likely break the deploy too.
  echo "ERROR: Could not capture a restore point before deploying." >&2
  echo "       Nothing has been changed yet, so the running system is still intact." >&2
  echo "       Fix the cause, or re-run with SKIP_RESTORE_POINT=1 to deploy anyway." >&2
  write_status "failed" 1 "restore point capture failed"
  echo "[DEPLOY_FAILED:restore_point_failed]"
  exit 1
fi

# ── Step 2: Pull latest code ────────────────────────────────────────────────
echo ""
echo "[DEPLOY_STEP:pulling]"
echo "==> [1/4] Pulling latest code"
cd "$PROJECT_DIR"

# Snapshot the md5 of every file whose change must invalidate the rest of this
# run, BEFORE pulling.
#
#  - deploy.sh itself -> self-restart below, so a bugfix reaches production
#  - backend/Dockerfile, docker-compose.yml, backend/requirements.txt ->
#    backend image needs rebuilding (deps are baked into the image; backend
#    source is bind-mounted, but Python packages are not)
#  - deploy-service/* -> deploy-service runs server.js from its IMAGE, so a new
#    server.js (e.g. the restore point endpoints) needs a rebuild + recreate
PRE_PULL_MD5=$(md5sum "$PROJECT_DIR/deploy-service/deploy.sh" 2>/dev/null | awk '{print $1}')
PRE_PULL_DOCKERFILE_MD5=$(md5sum "$PROJECT_DIR/backend/Dockerfile" 2>/dev/null | awk '{print $1}')
PRE_PULL_COMPOSE_MD5=$(md5sum "$PROJECT_DIR/docker-compose.yml" 2>/dev/null | awk '{print $1}')
PRE_PULL_OVERRIDE_MD5=$(md5sum "$PROJECT_DIR/docker-compose.override.yml" 2>/dev/null | awk '{print $1}')
PRE_PULL_REQS_MD5=$(md5sum "$PROJECT_DIR/backend/requirements.txt" 2>/dev/null | awk '{print $1}')
PRE_PULL_DEPLOYSVC_MD5=$(cat "$PROJECT_DIR/deploy-service/server.js" \
  "$PROJECT_DIR/deploy-service/Dockerfile" \
  "$PROJECT_DIR/deploy-service/package.json" 2>/dev/null | md5sum | awk '{print $1}')

# Fetch + explicit single-branch merge. Plain `git pull --ff-only` derives its
# merge heads from FETCH_HEAD, which races with the background workers also
# running `git fetch` on this repo (host deploy-worker commit-refresh /
# server.js startup). That race can produce "fatal: Cannot fast-forward to
# multiple branches." Merging an explicit ref avoids the ambiguity entirely.
if ! git fetch --prune origin main; then
  echo "ERROR: git fetch failed (network or auth problem)." >&2
  write_status "failed" 1 "git fetch failed"
  echo "[DEPLOY_FAILED:git_pull_failed]"
  exit 1
fi
if ! git merge --ff-only origin/main; then
  echo "ERROR: git pull failed (local changes conflict with origin/main)." >&2
  write_status "failed" 1 "git pull failed"
  echo "[DEPLOY_FAILED:git_pull_failed]"
  exit 1
fi
echo "==> git pull successful"

# ── Self-restart after pull if THIS script changed ─────────────────────────
# The currently executing deploy.sh is loaded at start; if git pull just
# delivered a NEWER deploy.sh (e.g. a bugfix like `npm install --include=dev`),
# this stale in-memory copy would keep running the OLD flow and the fix would
# never take effect. Restart with the freshly-pulled script instead.
POST_PULL_MD5=$(md5sum "$PROJECT_DIR/deploy-service/deploy.sh" 2>/dev/null | awk '{print $1}')
if [ -n "$PRE_PULL_MD5" ] && [ -n "$POST_PULL_MD5" ] && [ "$PRE_PULL_MD5" != "$POST_PULL_MD5" ]; then
  echo "==> deploy.sh changed during pull — restarting with the updated script"
  # `exec 9>` above is re-run in the new process; opening the lock file again
  # closes the inherited fd and re-acquires the flock cleanly.
  exec bash "$PROJECT_DIR/deploy-service/deploy.sh"
fi

# ── Step 2 & 3: Install deps + Build frontend (on HOST via nsenter) ────────
# Build MUST run in the host namespace so it uses the same Node.js version
# (v24) and OS (glibc) as the production `next start` service. Running inside
# this Alpine/musl container (Node 22) causes native module issues (sharp,
# playwright) and build hangs.
HOST_NODE_BIN="/root/.nvm/versions/node/v24.20.0/bin"
HOST_FRONTEND_DIR="$HOST_PROJECT_DIR/frontend"
host_build() {
  host env "PATH=$HOST_NODE_BIN:/usr/local/bin:/usr/bin:/bin" "NODE_ENV=production" "NODE_OPTIONS=--max-old-space-size=4096" \
    bash -c "cd '$HOST_FRONTEND_DIR' && $*"
}

echo ""
echo "[DEPLOY_STEP:installing]"
echo "==> [2/4] Installing frontend dependencies"
echo "    (running in HOST namespace with Node v24)"

# NOTE: NODE_ENV=production (set below for EVERY host command) makes plain
# `npm install` SKIP devDependencies. Next.js production builds still need
# build-time tooling from devDependencies (tailwindcss, @tailwindcss/postcss,
# typescript, etc.) — omitting them breaks `next build` with
# "Cannot find module '@tailwindcss/postcss'". Pass `--include=dev` so
# devDependencies are ALWAYS installed, regardless of NODE_ENV.
#
# `npm ci` (not `npm install`): it installs exactly what package-lock.json
# pins and NEVER rewrites the lockfile. `npm install` rewrote
# frontend/package-lock.json on every deploy (npm metadata drift such as the
# `libc` fields), leaving the worktree dirty; the next deploy then aborted in
# `git merge --ff-only` with "local changes would be overwritten" whenever
# origin/main also touched that file. If this fails, package.json and the
# lockfile are out of sync — run `npm install` locally and commit the lockfile.
if ! host_build "npm ci --include=dev"; then
  echo "ERROR: npm ci failed (package.json and package-lock.json are out of sync?)." >&2
  echo "       Run 'npm install' locally, commit the updated lockfile, then re-deploy." >&2
  write_status "failed" 2 "npm ci failed"
  echo "[DEPLOY_FAILED:npm_ci_failed]"
  exit 2
fi
echo "==> npm ci successful"

echo ""
echo "[DEPLOY_STEP:building]"
echo "==> [3/4] Building frontend (production)"

if ! host_build npm run build; then
  echo "ERROR: npm run build failed." >&2
  write_status "failed" 3 "npm run build failed"
  echo "[DEPLOY_FAILED:build_failed]"
  exit 3
fi
echo "==> Frontend build successful"

# ── Step 4: Restart services ────────────────────────────────────────────────
echo ""
echo "[DEPLOY_STEP:restarting]"
echo "==> [4/4] Restarting services"

# Requirement: every deploy must FULLY restart every running container EXCEPT
# the WhatsApp gateway. Restarting WhatsApp drops the paired session and forces
# a QR re-scan, so it is deliberately kept alive across deploys.
#
# Excluded from the generic loop below:
#   - WhatsApp gateway(s)   -> session must survive (never restart)
#   - orange_flow_deploy    -> THIS container is running the deploy itself;
#                              restarting it aborts the deploy and kills the
#                              live log stream. Its image is rebuilt + recreated
#                              separately below ONLY when its sources change.
#   - frontend / backend    -> handled further down with build/rebuild-aware
#                              logic, so skip them here to avoid double restarts.
echo "--> Restarting all containers except WhatsApp (db, redis, ...)"

for name in $(docker ps --format '{{.Names}}'); do
  case "$name" in
    *whatsapp*|*wa_gateway*|*wa-gateway*)
      echo "    KEEP ALIVE (WhatsApp session): $name"
      continue ;;
    orange_flow_deploy)
      echo "    SKIP (deploy orchestrator running this deploy): $name"
      continue ;;
    orange_flow_frontend|orange_flow_frontend_dev|orange_flow_backend)
      continue ;;
  esac
  echo "--> Restarting $name"
  if docker restart "$name" >/dev/null 2>&1; then
    echo "==> $name restarted"
  else
    echo "WARNING: Failed to restart $name" >&2
  fi
done

# A restarted Postgres needs a moment to accept connections; wait for its
# healthcheck before the backend comes back up so it does not boot into
# connection errors.
for _ in $(seq 1 30); do
  DB_HEALTH=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' orange_flow_db 2>/dev/null || echo none)
  [ "$DB_HEALTH" = "healthy" ] && break
  sleep 1
done

echo "--> Restarting frontend (docker: orange_flow_frontend)"
# IMPORTANT: The frontend MUST be restarted after a rebuild so `next start`
# loads the freshly built .next. An old `next start` process kept running
# against an overwritten .next serves mismatched client/server chunks and
# renders BLANK pages. A failed restart is NOT acceptable here.
#
# The frontend runs as the `orange_flow_frontend` compose container. The host
# systemd unit `orangeflow-frontend` is intentionally DISABLED — keeping both
# enabled made them race for port 3000 (EADDRINUSE) and crash-loop.
NEED_FRONTEND_RECREATE=false
if [ -n "${PRE_PULL_COMPOSE_MD5:-}" ] && [ "$PRE_PULL_COMPOSE_MD5" != "$(md5sum "$PROJECT_DIR/docker-compose.yml" 2>/dev/null | awk '{print $1}')" ]; then
  NEED_FRONTEND_RECREATE=true
fi
if [ -n "${PRE_PULL_OVERRIDE_MD5:-}" ] && [ "$PRE_PULL_OVERRIDE_MD5" != "$(md5sum "$PROJECT_DIR/docker-compose.override.yml" 2>/dev/null | awk '{print $1}')" ]; then
  NEED_FRONTEND_RECREATE=true
fi

if [ "$NEED_FRONTEND_RECREATE" = true ] && compose --profile production up -d --no-deps frontend; then
  echo "==> Frontend recreated (docker-compose config changed)"
elif docker restart orange_flow_frontend >/dev/null 2>&1; then
  echo "==> Frontend restarted"
elif compose --profile production up -d --no-deps frontend; then
  echo "==> Frontend container started (was not running)"
else
  echo "ERROR: Could not restart frontend container. The old " >&2
  echo "       next start process would keep serving a stale/mismatched build" >&2
  echo "       and render blank pages. Aborting deploy." >&2
  write_status "failed" 4 "frontend restart failed"
  echo "[DEPLOY_FAILED:frontend_restart_failed]" >&2
  exit 4
fi

# Verify the running container actually restarted after the build.
FIS=$(docker inspect -f '{{.State.StartedAt}}' orange_flow_frontend 2>/dev/null || echo "")
echo "    Frontend container StartedAt: ${FIS:-unknown}"
case "$FIS" in
  ""|"unknown") echo "WARNING: Could not confirm frontend restart timestamp" >&2 ;;
  *) echo "    (deploy started at epoch START_TIME=$START_TIME)" ;;
esac

# ── Backend: rebuild image if Dockerfile/compose/requirements changed ───────
# `docker restart` only restarts the existing container — it does NOT pick up
# Dockerfile changes (e.g. adding apt packages) or new Python packages from
# requirements.txt. We snapshot the md5 of Dockerfile, docker-compose.yml and
# requirements.txt BEFORE git pull, compare AFTER, and rebuild only when they
# actually changed. This keeps fast-path restarts fast (~1s) while ensuring
# infra/dependency changes are applied.
NEED_BACKEND_REBUILD=false
POST_PULL_DOCKERFILE_MD5=$(md5sum "$PROJECT_DIR/backend/Dockerfile" 2>/dev/null | awk '{print $1}')
POST_PULL_COMPOSE_MD5=$(md5sum "$PROJECT_DIR/docker-compose.yml" 2>/dev/null | awk '{print $1}')
POST_PULL_REQS_MD5=$(md5sum "$PROJECT_DIR/backend/requirements.txt" 2>/dev/null | awk '{print $1}')

if [ -n "${PRE_PULL_DOCKERFILE_MD5:-}" ] && [ "$PRE_PULL_DOCKERFILE_MD5" != "${POST_PULL_DOCKERFILE_MD5:-}" ]; then
  echo "    Dockerfile changed — backend image rebuild required"
  NEED_BACKEND_REBUILD=true
fi
if [ -n "${PRE_PULL_COMPOSE_MD5:-}" ] && [ "$PRE_PULL_COMPOSE_MD5" != "${POST_PULL_COMPOSE_MD5:-}" ]; then
  echo "    docker-compose.yml changed — backend image rebuild required"
  NEED_BACKEND_REBUILD=true
fi
if [ -n "${PRE_PULL_REQS_MD5:-}" ] && [ "$PRE_PULL_REQS_MD5" != "${POST_PULL_REQS_MD5:-}" ]; then
  echo "    backend/requirements.txt changed — backend image rebuild required"
  NEED_BACKEND_REBUILD=true
fi

echo "--> Restarting backend (docker: orange_flow_backend)"
if [ "$NEED_BACKEND_REBUILD" = true ]; then
  echo "    Rebuilding backend image (Dockerfile, docker-compose.yml or requirements.txt changed)..."
  if compose build backend; then
    echo "    Backend image rebuilt successfully"
  else
    echo "ERROR: Backend image rebuild failed" >&2
    write_status "failed" 5 "backend image rebuild failed"
    echo "[DEPLOY_FAILED:backend_build_failed]"
    exit 5
  fi
  # `docker restart` reuses the EXISTING container, so it would keep running
  # the old image even after a successful rebuild. Recreate the container from
  # the freshly built image instead (--no-deps: db/redis are already handled).
  if compose up -d --no-deps backend; then
    echo "==> Backend recreated with the new image"
  else
    echo "ERROR: Could not recreate backend container with the new image" >&2
    write_status "failed" 5 "backend container recreate failed"
    echo "[DEPLOY_FAILED:backend_recreate_failed]"
    exit 5
  fi
elif docker restart orange_flow_backend; then
  echo "==> Backend restarted"
else
  echo "WARNING: Failed to restart backend container"
fi

# ── Deploy service: rebuild image if its sources changed ────────────────────
# server.js is baked into the deploy-service IMAGE, so a new server.js (e.g. the
# /api/restore-point/* endpoints) is invisible to the running container until the
# image is rebuilt and the container is recreated. `docker restart` would keep the
# old server.js, so `up -d --build` is required here.
#
# This is done AFTER the backend restart on purpose: recreating the deploy
# service kills the process tree that is running this script's output stream, so
# it must be the last thing the deploy does.
POST_PULL_DEPLOYSVC_MD5=$(cat "$PROJECT_DIR/deploy-service/server.js" \
  "$PROJECT_DIR/deploy-service/Dockerfile" \
  "$PROJECT_DIR/deploy-service/package.json" 2>/dev/null | md5sum | awk '{print $1}')

if [ -n "${PRE_PULL_DEPLOYSVC_MD5:-}" ] && [ "$PRE_PULL_DEPLOYSVC_MD5" != "${POST_PULL_DEPLOYSVC_MD5:-}" ]; then
  echo ""
  echo "--> Deploy service sources changed — rebuilding + recreating"
  if compose up -d --build deploy-service; then
    echo "==> Deploy service rebuilt (log streaming for THIS deploy stops here; the new service is live)"
  else
    echo "WARNING: deploy-service rebuild failed — the previous version is still running" >&2
  fi
fi

# ── Step 5: Verify ──────────────────────────────────────────────────────────
echo ""
echo "[DEPLOY_STEP:verifying]"
echo "==> Waiting for services to come up..."

FRONTEND_OK=false
BACKEND_OK=false

# Frontend must not only return HTTP 200 but actually stream a rendered shell.
# A stale/mismatched `next start` (build rebuilt without a service restart)
# returns 200 but serves an empty/blank page, which is exactly the bug we must
# catch.
frontend_shell_ok() {
  local body
  # Container reaches the host's frontend via host.docker.internal (host-gateway).
  body=$(curl -sf --max-time 10 "http://host.docker.internal:3000/login" 2>/dev/null || \
        curl -sf --max-time 10 "http://172.17.0.1:3000/login" 2>/dev/null) || return 1
  # Next.js always renders <body ...> ...; an empty/mismatched build has a bare head.
  echo "$body" | grep -q "<body" && echo "$body" | grep -qi "class="
}

backend_ok() {
  curl -sf -o /dev/null --max-time 10 http://host.docker.internal:8000/docs 2>/dev/null || \
    curl -sf -o /dev/null --max-time 10 http://172.17.0.1:8000/docs 2>/dev/null
}

# Poll instead of a fixed sleep: after the DB restart the backend can need
# 15-30s to finish boot migrations, and a flat 10s wait reported a healthy
# backend as "NOT responding".
for _ in $(seq 1 90); do
  if [ "$FRONTEND_OK" = false ] && frontend_shell_ok; then
    FRONTEND_OK=true
  fi
  if [ "$BACKEND_OK" = false ] && backend_ok; then
    BACKEND_OK=true
  fi
  if [ "$FRONTEND_OK" = true ] && [ "$BACKEND_OK" = true ]; then
    break
  fi
  sleep 1
done

if [ "$FRONTEND_OK" = true ]; then
  echo "    Frontend  : http://localhost:3000  -> OK (shell rendered)"
else
  echo "    Frontend  : http://localhost:3000  -> responding but EMPTY/BLANK (stale build!)" >&2
fi

if [ "$BACKEND_OK" = true ]; then
  echo "    Backend   : http://localhost:8000  -> OK"
else
  echo "    Backend   : http://localhost:8000  -> NOT responding"
fi

# Remove trap — we completed successfully
trap - EXIT

DURATION=$(elapsed)

if [ "$FRONTEND_OK" = true ] && [ "$BACKEND_OK" = true ]; then
  write_status "completed" 0 "Deploy successful — all services healthy"
  echo ""
  echo "  RESULT: Deploy SUCCESS (duration: $DURATION)"
  echo "[DEPLOY_COMPLETE]"
elif [ "$FRONTEND_OK" = false ]; then
  # Blank/stale frontend is a hard failure — pages render empty to users.
  write_status "failed" 1 "Deploy failed — frontend is serving a blank/stale build. Restart needed."
  echo ""
  echo "  RESULT: Deploy FAILED — frontend serving blank/stale build" >&2
  echo "  Fix    : run 'docker restart orange_flow_frontend' and redeploy." >&2
  echo "[DEPLOY_FAILED:frontend_blank_after_deploy]"
  exit 1
else
  write_status "completed" 0 "Deploy finished with warnings — some services may not be responding"
  echo ""
  echo "  RESULT: Deploy completed with warnings (duration: $DURATION)"
  echo "[DEPLOY_COMPLETE]"
fi
