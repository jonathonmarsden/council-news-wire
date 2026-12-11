"""The server deploys a commit only when its required checks have passed."""
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "checks_state", Path(__file__).resolve().parents[1] / "scripts/deployment/checks_state.py")
cs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cs)


def run(name, conclusion="success", status="completed", id=1):
    return {"name": name, "status": status, "conclusion": conclusion, "id": id}


def all_green():
    return [run(n) for n in cs.REQUIRED]


def test_all_required_green_passes():
    assert cs.evaluate(all_green() + [run("lint", "failure")]) == ("pass", "")


def test_no_checks_yet_is_pending_not_pass():
    """Master is on GitHub seconds before its checks exist."""
    state, detail = cs.evaluate([])
    assert state == "pending" and "docker" in detail


def test_running_check_is_pending():
    runs = all_green()[:-1] + [run("docker", None, "in_progress")]
    assert cs.evaluate(runs) == ("pending", "docker")


def test_failed_check_fails_even_if_others_are_running():
    runs = [run("test (3.12)", "failure"), run("docker", None, "in_progress")]
    assert cs.evaluate(runs) == ("fail", "test (3.12)")


def test_a_rerun_that_passes_replaces_the_failure():
    runs = all_green() + [run("docker", "failure", id=0)]
    assert cs.evaluate(runs)[0] == "pass"
    runs = all_green() + [run("docker", "failure", id=99)]
    assert cs.evaluate(runs) == ("fail", "docker")


def test_skipped_required_check_does_not_pass():
    runs = all_green()[:-1] + [run("docker", "skipped")]
    assert cs.evaluate(runs) == ("pending", "docker")


def test_unreachable_github_is_unknown(monkeypatch, capsys):
    def boom(sha, timeout=20):
        raise OSError("no route")
    monkeypatch.setattr(cs, "fetch", boom)
    assert cs.main(["x", "abc"]) == 0
    assert capsys.readouterr().out.startswith("unknown OSError")
