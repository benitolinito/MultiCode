#!/bin/sh
# Serialize full builds across parallel agents: one `npm run build` at a time.
# Usage: sh plans/hardening/build-locked.sh [extra command run under the same lock]
LOCK="${TMPDIR:-/tmp}/multicode-build.lock"
i=0
while ! mkdir "$LOCK" 2>/dev/null; do
  i=$((i+1)); [ "$i" -gt 900 ] && { echo "build lock stuck: rm -rf $LOCK" >&2; exit 1; }
  sleep 2
done
trap 'rmdir "$LOCK"' EXIT INT TERM
cd "$(dirname "$0")/../.." || exit 1
npm run build >/dev/null 2>&1 || npm run build || exit 1
[ $# -gt 0 ] && "$@"
exit 0
