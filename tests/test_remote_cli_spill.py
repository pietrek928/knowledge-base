"""Unit tests for kb-cli fail evidence spill (no live Gemini)."""

from __future__ import annotations

import json
from pathlib import Path

from knowledge_base import remote_cli


class _FakeResp:
    def __init__(self, body: dict, *, ok: bool = True) -> None:
        self._body = body
        self._ok = ok

    def raise_for_status(self) -> None:
        if not self._ok:
            raise RuntimeError("browsers snapshot failed")

    def json(self) -> dict:
        return self._body


class _FakeClient:
    def __init__(self, body: dict | None = None, *, fail: bool = False) -> None:
        self.body = body if body is not None else {"browsers": []}
        self.fail = fail

    def get(self, path: str) -> _FakeResp:
        assert path == "/ext/browsers"
        if self.fail:
            raise RuntimeError("unreachable")
        return _FakeResp(self.body)


def _home(monkeypatch, tmp_path: Path) -> Path:
    monkeypatch.setattr(remote_cli.Path, "home", lambda: tmp_path)
    return tmp_path / ".kb-gemini" / "reports" / "_debug"


def test_spill_html_only_without_evidence_pack(tmp_path, monkeypatch):
    debug_dir = _home(monkeypatch, tmp_path)
    out = remote_cli._spill_debug_html_in_dict(
        {"debug_html": "<html>miss</html>", "debug_reason": "picker"},
        "cmd-html",
    )
    html_path = debug_dir / "kb-debug-cmd-html.html"
    assert html_path.read_text(encoding="utf-8") == "<html>miss</html>"
    assert out["debug_html_path"] == str(html_path)
    assert out["debug_html_chars"] == len("<html>miss</html>")
    assert "debug_html" not in out
    assert not (debug_dir / "kb-composer-cmd-html.txt").exists()
    assert not (debug_dir / "kb-fail-diag-cmd-html.json").exists()


def test_query_fail_evidence_pack_writes_files(tmp_path, monkeypatch):
    debug_dir = _home(monkeypatch, tmp_path)
    meta_src = tmp_path / "build-meta.json"
    meta_src.write_text('{"contentHash": "abc"}\n', encoding="utf-8")
    monkeypatch.setattr(remote_cli, "_BUILD_META_SRC", meta_src)

    fail_diag = {
        "submit_phase": "enter",
        "composer_preview": "hello brief",
        "composer_chars": 11,
    }
    cmd = {
        "id": "cmd-fail",
        "status": "error",
        "result": {
            "error": "submit not accepted",
            "debug_html": "<html>fail</html>",
            "composer_text": "full composer body that should not stay on stdout",
            "fail_diag": fail_diag,
        },
        "events": [],
    }
    client = _FakeClient({"browsers": [{"browser_id": "b1", "busy": True}]})
    out = remote_cli._apply_debug_spill(cmd, client=client, evidence_pack=True)
    result = out["result"]

    html_path = debug_dir / "kb-debug-cmd-fail.html"
    composer_path = debug_dir / "kb-composer-cmd-fail.txt"
    diag_path = debug_dir / "kb-fail-diag-cmd-fail.json"
    browsers_path = debug_dir / "kb-browsers-cmd-fail.json"
    meta_path = debug_dir / "kb-build-meta-cmd-fail.json"

    assert html_path.read_text(encoding="utf-8") == "<html>fail</html>"
    assert composer_path.read_text(encoding="utf-8") == (
        "full composer body that should not stay on stdout"
    )
    assert json.loads(diag_path.read_text(encoding="utf-8")) == fail_diag
    assert json.loads(browsers_path.read_text(encoding="utf-8"))["browsers"][0]["busy"] is True
    assert json.loads(meta_path.read_text(encoding="utf-8"))["contentHash"] == "abc"

    assert result["debug_html_path"] == str(html_path)
    assert result["composer_txt_path"] == str(composer_path)
    assert result["fail_diag_path"] == str(diag_path)
    assert result["browsers_json_path"] == str(browsers_path)
    assert result["build_meta_path"] == str(meta_path)
    assert result["fail_diag"] == fail_diag
    assert "debug_html" not in result
    assert "composer_text" not in result


def test_composer_preview_fallback_and_best_effort_snapshots(tmp_path, monkeypatch):
    debug_dir = _home(monkeypatch, tmp_path)
    monkeypatch.setattr(remote_cli, "_BUILD_META_SRC", tmp_path / "missing-build-meta.json")
    cmd = {
        "id": "cmd-preview",
        "status": "timeout",
        "result": {
            "error": "command timed out",
            "fail_diag": {"composer_preview": "unsent prompt"},
        },
        "events": [],
    }
    out = remote_cli._apply_debug_spill(
        cmd, client=_FakeClient(fail=True), evidence_pack=True
    )
    result = out["result"]
    composer_path = debug_dir / "kb-composer-cmd-preview.txt"
    assert composer_path.read_text(encoding="utf-8") == "unsent prompt"
    assert result["composer_txt_path"] == str(composer_path)
    assert result["fail_diag"]["composer_preview"] == "unsent prompt"
    assert "browsers_json_path" not in result
    assert "build_meta_path" not in result


def test_harvest_thin_timeout_from_events(tmp_path, monkeypatch):
    debug_dir = _home(monkeypatch, tmp_path)
    cmd = {
        "id": "cmd-harvest",
        "status": "timeout",
        "result": {"error": "command timed out"},
        "events": [
            {
                "seq": 1,
                "type": "delta",
                "payload": {
                    "composing": True,
                    "compose_phase": "after_type",
                    "submit_phase": "send_click",
                    "debug_html": "<html>late</html>",
                    "composer_text": "still in composer",
                    "fail_diag": {"submit_phase": "send_click"},
                    "debug_reason": "submit_timeout",
                },
            }
        ],
    }
    out = remote_cli._apply_debug_spill(cmd, evidence_pack=True)
    result = out["result"]
    assert result["error"] == "command timed out"
    assert result["debug_reason"] == "submit_timeout"
    assert result["submit_phase"] == "send_click"
    assert result["fail_diag"]["submit_phase"] == "send_click"
    assert (debug_dir / "kb-debug-cmd-harvest.html").read_text(encoding="utf-8") == (
        "<html>late</html>"
    )
    assert (debug_dir / "kb-composer-cmd-harvest.txt").read_text(encoding="utf-8") == (
        "still in composer"
    )
    assert "debug_html" not in result
    assert "composer_text" not in result
