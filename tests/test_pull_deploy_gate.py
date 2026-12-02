"""pull-deploy.sh holds a commit until its checks pass.

Runs the real script against a throwaway repository, with docker, flock and
curl replaced by stubs and the checker replaced by one that says what the
test tells it to.
"""
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/deployment/pull-deploy.sh"

pytestmark = pytest.mark.skipif(shutil.which("git") is None or shutil.which("bash") is None,
                                reason="needs git and bash")


def sh(cmd, cwd, **env):
    return subprocess.run(cmd, cwd=cwd, shell=True, text=True, capture_output=True,
                          env={**os.environ, **env})


@pytest.fixture
def box(tmp_path):
    origin, work, bin_ = tmp_path / "origin.git", tmp_path / "work", tmp_path / "bin"
    ident = "-c user.name=t -c user.email=t@example.invalid"
    sh(f"git init -q --bare -b master {origin}", tmp_path)
    sh(f"git clone -q {origin} {work}", tmp_path)
    (work / "scripts/deployment").mkdir(parents=True)
    (work / "scripts/deployment/checks_state.py").write_text(
        "import os\nprint(os.environ.get('FAKE_STATE', 'pass'))\n")
    (work / ".gitignore").write_text(".deployed_sha\n.deploy_failed\n.deploy_held\n.env\nalerts.log\n.ops.lock\n")
    sh(f"git add -A && git {ident} commit -q -m one && git push -q origin HEAD:master", work)
    first = sh("git rev-parse HEAD", work).stdout.strip()
    (work / ".deployed_sha").write_text(first + "\n")
    (work / ".env").write_text("DISCORD_WEBHOOK_ALERTS=https://example.invalid/hook\n")
    # A second commit lands on master.
    (work / "new.txt").write_text("x")
    sh(f"git add -A && git {ident} commit -q -m two && git push -q origin HEAD:master && git reset -q --hard {first}", work)
    second = sh("git rev-parse origin/master", work).stdout.strip()

    bin_.mkdir()
    stubs = {
        # the image always "contains" whatever is checked out
        "docker": '#!/bin/bash\ncase "$*" in *"rev-parse HEAD"*) git rev-parse HEAD;; esac\nexit 0\n',
        "flock": '#!/bin/bash\nwhile [ $# -gt 0 ]; do case "$1" in -n|-x|-s) shift;; -w) shift 2;; [0-9]*|*.lock) shift;; *) break;; esac; done\n[ $# -gt 0 ] && exec "$@"\nexit 0\n',
        "curl": '#!/bin/bash\nprintf "%s\\n" "$*" >> alerts.log\n',
    }
    for name, body in stubs.items():
        (bin_ / name).write_text(body)
        (bin_ / name).chmod(0o755)
    script = tmp_path / "pull-deploy.sh"
    text = SCRIPT.read_text()
    assert "cd /opt/council-news-bot" in text and "/var/lock/council-bot-deploy.lock" in text
    script.write_text(text.replace("cd /opt/council-news-bot", f"cd {work}")
                      .replace("/var/lock/council-bot-deploy.lock", str(tmp_path / "deploy.lock")))

    def run(**env):
        return sh(f"bash {script}", work, PATH=f"{bin_}:{os.environ['PATH']}", **env)
    return work, first, second, run


def head(work):
    return sh("git rev-parse HEAD", work).stdout.strip()


def alerts(work):
    f = work / "alerts.log"
    return f.read_text() if f.exists() else ""


def test_passing_commit_is_deployed(box):
    work, first, second, run = box
    r = run(FAKE_STATE="pass")
    assert f"deployed {second}" in r.stdout, r.stdout + r.stderr
    assert head(work) == second
    assert (work / ".deployed_sha").read_text().strip() == second


def test_pending_commit_is_held_quietly_then_deployed(box):
    work, first, second, run = box
    r = run(FAKE_STATE="pending docker")
    assert "holding" in r.stdout and head(work) == first
    assert alerts(work) == ""
    assert f"deployed {second}" in run(FAKE_STATE="pass").stdout
    assert not (work / ".deploy_held").exists()


def test_failed_commit_is_never_deployed_and_reported_once(box):
    work, first, second, run = box
    for _ in range(3):
        r = run(FAKE_STATE="fail test (3.10)")
        assert head(work) == first, r.stdout + r.stderr
    assert alerts(work).count("checks failed") == 1
    assert "allowed_mentions\\\":{\\\"parse\\\":[]}" in alerts(work) or '"parse":[]' in alerts(work)


def test_github_unreachable_holds(box):
    work, first, second, run = box
    assert "holding" in run(FAKE_STATE="unknown OSError").stdout
    assert head(work) == first


def test_long_wait_is_reported_once(box):
    work, first, second, run = box
    (work / ".deploy_held").write_text(f"{second} 1000 \n")
    run(FAKE_STATE="pending docker")
    run(FAKE_STATE="pending docker")
    assert alerts(work).count("Still not deploying") == 1


def test_force_deploys_without_asking(box):
    work, first, second, run = box
    assert f"deployed {second}" in run(FAKE_STATE="fail docker", FORCE="1").stdout
