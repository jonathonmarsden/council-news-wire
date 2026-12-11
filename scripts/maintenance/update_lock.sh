#!/usr/bin/env bash
# Rebuild the dependency locks (requirements.txt, requirements-dev.txt) at the
# newest versions the bounds in the .in files allow.
#
#   scripts/maintenance/update_lock.sh            # upgrade everything
#   scripts/maintenance/update_lock.sh requests   # upgrade one package
#   COOLDOWN_DAYS=0 scripts/maintenance/update_lock.sh urllib3   # urgent fix
#
# Releases younger than COOLDOWN_DAYS (default 7) are ignored: a hijacked
# release of a popular package is usually found and withdrawn within days,
# and nothing here needs a version on the day it is published.
#
# This replaces Dependabot for Python. Dependabot cannot rebuild a lock made
# by uv: its pull requests duplicated hash lines and failed to install.
# Review the diff, run the tests, and open a pull request as usual.
set -euo pipefail
cd "$(dirname "$0")/../.."

COOLDOWN_DAYS="${COOLDOWN_DAYS:-7}"
CUTOFF=$(python3 -c "import datetime as d; print((d.datetime.now(d.timezone.utc) - d.timedelta(days=$COOLDOWN_DAYS)).strftime('%Y-%m-%dT%H:%M:%SZ'))")

if [ "$#" -gt 0 ]; then
  UPGRADE=()
  for p in "$@"; do UPGRADE+=(--upgrade-package "$p"); done
else
  UPGRADE=(--upgrade)
fi

for f in requirements requirements-dev; do
  uv pip compile --quiet --universal --python-version 3.12 --generate-hashes \
    --exclude-newer "$CUTOFF" "${UPGRADE[@]}" "$f.in" -o "$f.txt" \
    --custom-compile-command "scripts/maintenance/update_lock.sh"
done

echo "Locks rebuilt, ignoring releases after $CUTOFF. Changed versions:"
git diff -U0 -- requirements.txt requirements-dev.txt | grep -E '^[+-][A-Za-z0-9_.-]+==' || echo "  none"
