#!/bin/bash
# Write .env.scrape: the settings the scraper service is allowed to see.
#
#   scripts/deployment/make_scrape_env.sh [source .env] [output]
#
# Copies only the keys listed below from .env. Everything else stays out,
# above all the Bluesky passwords, the website write token and the email
# password. Run on every deploy; run it by hand after editing .env.
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC="${1:-.env}"
OUT="${2:-.env.scrape}"

# What a scrape needs: where the database is, how to fetch, how long a story
# stays fresh, where to report trouble, and the token that reads (only) the
# mailbox councils send releases to.
ALLOWED='DATABASE_URL|MAILBOX_TOKEN|MAILBOX_URL|COUNCIL_BOT_PROXY|COUNCIL_BOT_ROTATING_PROXY|USER_AGENT|MAX_ARTICLE_AGE_DAYS|LOG_LEVEL|DISCORD_WEBHOOK_LOGS|DISCORD_WEBHOOK_ALERTS|DISCORD_MENTION_USER_ID'

[ -r "$SRC" ] || { echo "make_scrape_env: cannot read $SRC" >&2; exit 1; }
TMP=$(mktemp "$OUT.XXXXXX")
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"
{
  echo "# Written by scripts/deployment/make_scrape_env.sh from $SRC. Do not edit: edit $SRC and run it again."
  grep -E "^($ALLOWED)=" "$SRC" || true
} > "$TMP"
grep -q '^DATABASE_URL=' "$TMP" || { echo "make_scrape_env: $SRC has no DATABASE_URL" >&2; exit 1; }
mv -f "$TMP" "$OUT"
trap - EXIT
