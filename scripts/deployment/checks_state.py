#!/usr/bin/env python3
"""Has this commit passed its tests? Used by pull-deploy.sh before deploying.

    python3 scripts/deployment/checks_state.py <commit>

Prints one word and exits 0:
    pass      every required check finished successfully
    pending   at least one required check has not finished (or not started)
    fail      at least one required check failed; the names follow
    unknown   GitHub could not be asked; the reason follows

The server used to deploy whatever was on master within ten minutes, whether
or not the tests had finished or passed. Reads GitHub's public API; the
repository is public, so no token is needed or stored.
"""
import json
import sys
import urllib.request

REPO = "jonathonmarsden/council-news-wire"
# The checks that must pass. The Python version the server runs, and the
# image build, matter most; the other versions guard against a lock that
# only installs on one of them.
REQUIRED = ("test (3.10)", "test (3.11)", "test (3.12)", "docker")
FAILED = {"failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"}


def evaluate(check_runs, required=REQUIRED):
    """(state, detail) from GitHub's check-run list for one commit."""
    latest = {}
    for run in check_runs:
        name = run.get("name")
        if name in required and (name not in latest or run.get("id", 0) > latest[name].get("id", 0)):
            latest[name] = run
    failed = sorted(n for n, r in latest.items() if r.get("conclusion") in FAILED)
    if failed:
        return "fail", ", ".join(failed)
    waiting = sorted(n for n in required
                     if n not in latest or latest[n].get("status") != "completed"
                     or latest[n].get("conclusion") != "success")
    if waiting:
        return "pending", ", ".join(waiting)
    return "pass", ""


def fetch(sha, timeout=20):
    url = f"https://api.github.com/repos/{REPO}/commits/{sha}/check-runs?per_page=100"
    req = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json", "User-Agent": "council-news-wire-deploy"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp).get("check_runs", [])


def main(argv):
    if len(argv) != 2:
        print("unknown usage: checks_state.py <commit>")
        return 0
    try:
        state, detail = evaluate(fetch(argv[1]))
    except Exception as e:  # network, rate limit, bad JSON: never deploy on a guess
        state, detail = "unknown", f"{type(e).__name__}: {e}"
    print(f"{state} {detail}".strip())
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
