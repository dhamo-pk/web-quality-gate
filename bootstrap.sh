#!/usr/bin/env bash
#
# Run the quality gate in a project that has NOT installed it.
#
#   curl -fsSL https://raw.githubusercontent.com/dhamo-pk/web-quality-gate/main/bootstrap.sh | bash
#   ...or, once cached:  ~/.cache/web-quality-gate/bin/wqg.mjs
#
# The gate lives in a shared cache, never in the project. A project therefore
# gains no dependency, no lockfile entry and nothing to keep in sync - it only
# needs its own quality.config.json. Updating everywhere is one `git pull` in
# the cache, which is the whole point of keeping GitHub as the source of truth.
set -euo pipefail

REPO="${WQG_REPO:-https://github.com/dhamo-pk/web-quality-gate.git}"
CACHE="${WQG_CACHE:-$HOME/.cache/web-quality-gate}"
REF="${WQG_REF:-main}"

log() { printf '  %s\n' "$*" >&2; }

if [ -d "$CACHE/.git" ]; then
  log "updating the gate in $CACHE"
  git -C "$CACHE" fetch --quiet origin "$REF"
  git -C "$CACHE" checkout --quiet "$REF"
  git -C "$CACHE" reset --hard --quiet "origin/$REF"
else
  log "cloning the gate into $CACHE"
  mkdir -p "$(dirname "$CACHE")"
  git clone --quiet --depth 1 --branch "$REF" "$REPO" "$CACHE"
fi

# Playwright is the gate's only runtime need. Install it INSIDE the cache, so
# the project's own node_modules is never touched and a project with no test
# tooling at all can still run the browser probes.
if [ ! -d "$CACHE/node_modules/playwright" ]; then
  log "installing playwright into the cache (first run only)"
  ( cd "$CACHE" && npm install --silent --no-audit --no-fund )
fi

# Browser binaries live in Playwright's own shared cache, so this is a no-op
# after the first machine-wide install.
if ! ( cd "$CACHE" && npx --no-install playwright install --dry-run chromium >/dev/null 2>&1 ); then
  log "downloading browser engines (first run only)"
  ( cd "$CACHE" && npx playwright install chromium webkit )
fi

exec node "$CACHE/bin/wqg.mjs" "$@"
