"""Scrape jobs run in a container that holds no account passwords."""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SECRET = re.compile(r"BLUESKY|PASSWORD|EDGE_INGEST|EMAIL|SENDGRID", re.I)


def test_scrape_env_carries_only_the_allowed_keys(tmp_path):
    src = tmp_path / ".env"
    # Dummy values only; built from pairs so this file never looks like a
    # real settings file to a secrets scanner.
    pairs = [
        ("BLUESKY_HANDLE_NSW", "a.bsky.social"), ("BLUESKY_PASSWORD_NSW", "dummy1"),
        ("BLUESKY_PASSWORD_ADMIN", "dummy2"), ("EDGE_INGEST_TOKEN", "dummy3"),
        ("EMAIL_HOST_PASSWORD", "dummy4"), ("DATABASE_URL", "sqlite:///dummy.db"),
        ("COUNCIL_BOT_PROXY", "http://proxy"), ("MAX_ARTICLE_AGE_DAYS", "10"),
        ("DISCORD_WEBHOOK_LOGS", "https://example.invalid/hook"),
        ("# BLUESKY_PASSWORD_VIC", "commented"), ("XDATABASE_URL", "nope"),
        ("MAILBOX_TOKEN", "readonly"),
    ]
    src.write_text("".join(f"{k}={v}\n" for k, v in pairs))
    out = tmp_path / ".env.scrape"
    r = subprocess.run(["bash", str(ROOT / "scripts/deployment/make_scrape_env.sh"), str(src), str(out)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    keys = [l.split("=")[0] for l in out.read_text().splitlines() if l and not l.startswith("#")]
    assert keys == ["DATABASE_URL", "COUNCIL_BOT_PROXY", "MAX_ARTICLE_AGE_DAYS", "DISCORD_WEBHOOK_LOGS", "MAILBOX_TOKEN"]
    assert "dummy" not in out.read_text().replace("dummy.db", "")
    assert oct(out.stat().st_mode & 0o777) == "0o600"


def test_scrape_env_refuses_a_source_without_a_database(tmp_path):
    src = tmp_path / ".env"
    src.write_text("=".join(("BLUESKY_PASSWORD_NSW", "dummy")) + "\n")
    out = tmp_path / ".env.scrape"
    r = subprocess.run(["bash", str(ROOT / "scripts/deployment/make_scrape_env.sh"), str(src), str(out)],
                       capture_output=True, text=True)
    assert r.returncode != 0 and not out.exists()


def test_allowlist_names_no_secret_of_the_accounts():
    text = (ROOT / "scripts/deployment/make_scrape_env.sh").read_text()
    allowed = re.search(r"ALLOWED='([^']+)'", text).group(1).split("|")
    assert "DATABASE_URL" in allowed
    assert not [k for k in allowed if SECRET.search(k)]


def test_scraper_service_does_not_load_the_full_env_file():
    compose = (ROOT / "docker-compose.yml").read_text()
    block = compose[compose.index("\n  scraper:"):compose.index("\n  db:")]
    assert ".env.scrape" in block
    assert not re.search(r"-\s+\.env\s*$", block, re.M)
    assert "image: council-news-wire:local" in block
    # the bot builds the image the scraper runs
    bot = compose[compose.index("\n  bot:"):compose.index("\n  scraper:")]
    assert "build: ." in bot and "image: council-news-wire:local" in bot


def test_every_scrape_job_runs_in_the_scraper_service():
    out = subprocess.run([sys.executable, str(ROOT / "scripts/deployment/generate_crontab.py")],
                         capture_output=True, text=True, cwd=ROOT).stdout
    scrape = [l for l in out.splitlines() if "--scrape-only" in l and not l.startswith("#")]
    assert len(scrape) == 48
    assert all(" scraper python3 main.py" in l for l in scrape)
    posting = [l for l in out.splitlines() if "process_global_queue" in l and not l.startswith("#")]
    assert posting and all(" bot python3" in l for l in posting)
