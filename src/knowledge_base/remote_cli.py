"""CLI client for Gemini remote commands via the knowledge-base server."""

from __future__ import annotations

import base64
import json
import mimetypes
import random
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import click
import httpx

from knowledge_base.ext_broker import parse_model_spec
from knowledge_base.ext_protocol import (
    TERMINAL_STATUSES,
    CommandKind,
    CommandStatus,
    EventType,
    SearchSource,
)

DEFAULT_URL = "http://127.0.0.1:9099"
TERMINAL = TERMINAL_STATUSES
_FAIL_STATUSES = frozenset(
    {CommandStatus.ERROR, CommandStatus.TIMEOUT, CommandStatus.CANCELLED}
)

# Total decoded image payload cap for query --image / --paste-clipboard-image.
_MAX_IMAGES_BYTES = 10 * 1024 * 1024
_IMAGE_MIME_BY_EXT = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
_ALLOWED_IMAGE_MIMES = frozenset(_IMAGE_MIME_BY_EXT.values())


def _sniff_image_mime(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return None


def _mime_for_image_path(path: Path, data: bytes) -> str:
    sniffed = _sniff_image_mime(data)
    if sniffed:
        return sniffed
    by_ext = _IMAGE_MIME_BY_EXT.get(path.suffix.lower())
    if by_ext:
        return by_ext
    guessed, _ = mimetypes.guess_type(str(path))
    if guessed in _ALLOWED_IMAGE_MIMES:
        return guessed
    raise click.ClickException(
        f"not a supported image (png/jpeg/webp/gif): {path}"
    )


def _load_image_file(path: Path) -> dict[str, str]:
    if not path.is_file():
        raise click.ClickException(f"image file not found: {path}")
    data = path.read_bytes()
    if not data:
        raise click.ClickException(f"image file is empty: {path}")
    mime = _mime_for_image_path(path, data)
    return {
        "mime": mime,
        "data_base64": base64.b64encode(data).decode("ascii"),
        "name": path.name,
    }


def _read_clipboard_image() -> dict[str, str]:
    """Read an image from the OS clipboard (Linux: wl-paste / xclip)."""
    attempts: list[tuple[list[str], str]] = []
    if shutil.which("wl-paste"):
        # Prefer typed targets when available.
        for mime in ("image/png", "image/jpeg", "image/webp", "image/gif"):
            attempts.append((["wl-paste", "--type", mime], mime))
        attempts.append((["wl-paste"], ""))
    if shutil.which("xclip"):
        for mime in ("image/png", "image/jpeg", "image/webp", "image/gif"):
            attempts.append(
                (["xclip", "-selection", "clipboard", "-t", mime, "-o"], mime)
            )
    if not attempts:
        raise click.ClickException(
            "clipboard image requires wl-paste (Wayland) or xclip (X11); neither found"
        )

    last_err = "no image on clipboard"
    for cmd, hint_mime in attempts:
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                check=False,
                timeout=10,
            )
        except (OSError, subprocess.TimeoutExpired) as err:
            last_err = str(err)
            continue
        if proc.returncode != 0 or not proc.stdout:
            err = (proc.stderr or b"").decode("utf-8", "replace").strip()
            last_err = err or f"{cmd[0]} returned no image data"
            continue
        data = proc.stdout
        mime = _sniff_image_mime(data) or (
            hint_mime if hint_mime in _ALLOWED_IMAGE_MIMES else None
        )
        if not mime:
            last_err = f"{cmd[0]} returned non-image clipboard data"
            continue
        ext = {
            "image/png": "png",
            "image/jpeg": "jpg",
            "image/webp": "webp",
            "image/gif": "gif",
        }[mime]
        return {
            "mime": mime,
            "data_base64": base64.b64encode(data).decode("ascii"),
            "name": f"clipboard.{ext}",
        }
    raise click.ClickException(
        f"no image on clipboard ({last_err})"
    )


def _collect_query_images(
    image_paths: tuple[str, ...] | list[str] | None,
    paste_clipboard_image: bool,
) -> list[dict[str, str]]:
    images: list[dict[str, str]] = []
    for raw in image_paths or ():
        images.append(_load_image_file(Path(raw).expanduser()))
    if paste_clipboard_image:
        images.append(_read_clipboard_image())
    if not images:
        return []
    total = 0
    for img in images:
        raw_len = len(base64.b64decode(img["data_base64"], validate=False))
        total += raw_len
        if img["mime"] not in _ALLOWED_IMAGE_MIMES:
            raise click.ClickException(f"unsupported image mime: {img['mime']}")
    if total > _MAX_IMAGES_BYTES:
        raise click.ClickException(
            f"images total {total} bytes exceeds {_MAX_IMAGES_BYTES} byte cap"
        )
    return images


def _gauss_sleep(mean: float, sigma: float, lo: float, hi: float) -> None:
    """Sleep a clamped Gaussian duration (no flat constant waits)."""
    t = max(lo, min(hi, random.gauss(mean, sigma)))
    time.sleep(t)


def _client(url: str) -> httpx.Client:
    return httpx.Client(base_url=url.rstrip("/"), timeout=httpx.Timeout(650.0, connect=10.0))


def _enqueue(client: httpx.Client, kind: CommandKind | str, params: dict[str, Any]) -> dict[str, Any]:
    r = client.post("/ext/commands", json={"kind": kind, "params": params})
    if r.status_code >= 400:
        raise click.ClickException(r.text or f"HTTP {r.status_code}")
    return r.json()


# Scratch for CLI-spilled fail evidence. Agents copy into reports/<UTC>-<slug>/.
# Package lives at src/knowledge_base/remote_cli.py; repo root is parents[2].
_BUILD_META_SRC = (
    Path(__file__).resolve().parents[2]
    / "extension"
    / "gemini-kb"
    / "dist"
    / "build-meta.json"
)
_FAIL_EVENT_TYPES = frozenset({"error", "timeout", "cancelled"})
_HARVEST_KEYS = (
    "debug_html",
    "debug_reason",
    "debug_html_length",
    "debug_url",
    "debug_title",
    "debug_menu",
    "composer_text",
    "fail_diag",
    "submit_phase",
    "compose_phase",
)


def _reports_debug_dir() -> Path:
    """Return ~/.kb-gemini/reports/_debug/, creating it if needed."""
    debug_dir = Path.home() / ".kb-gemini" / "reports" / "_debug"
    debug_dir.mkdir(parents=True, exist_ok=True)
    return debug_dir


def _payload_has_spill_fields(d: dict[str, Any]) -> bool:
    html = d.get("debug_html")
    composer = d.get("composer_text")
    fail_diag = d.get("fail_diag")
    if isinstance(html, str) and html:
        return True
    if isinstance(composer, str) and composer:
        return True
    if isinstance(fail_diag, dict) and fail_diag:
        return True
    preview = fail_diag.get("composer_preview") if isinstance(fail_diag, dict) else None
    return isinstance(preview, str) and bool(preview)


def _spill_debug_html_in_dict(
    d: dict[str, Any],
    command_id: str,
    *,
    evidence_pack: bool = False,
) -> dict[str, Any]:
    """Write large fail artifacts under ~/.kb-gemini/reports/_debug/; keep paths in JSON."""
    if not isinstance(d, dict):
        return d
    out = dict(d)
    debug_dir: Path | None = None

    html = out.get("debug_html")
    if isinstance(html, str) and html:
        debug_dir = _reports_debug_dir()
        path = debug_dir / f"kb-debug-{command_id}.html"
        path.write_text(html, encoding="utf-8")
        del out["debug_html"]
        out["debug_html_path"] = str(path)
        out["debug_html_chars"] = len(html)

    if evidence_pack:
        composer = out.get("composer_text")
        if not (isinstance(composer, str) and composer):
            fail_diag = out.get("fail_diag")
            if isinstance(fail_diag, dict):
                preview = fail_diag.get("composer_preview")
                if isinstance(preview, str) and preview:
                    composer = preview
        if isinstance(composer, str) and composer:
            try:
                if debug_dir is None:
                    debug_dir = _reports_debug_dir()
                cpath = debug_dir / f"kb-composer-{command_id}.txt"
                cpath.write_text(composer, encoding="utf-8")
                out["composer_txt_path"] = str(cpath)
                # Keep stdout JSON small; fail_diag.composer_preview is enough.
                out.pop("composer_text", None)
            except OSError:
                pass

        fail_diag = out.get("fail_diag")
        if isinstance(fail_diag, dict) and fail_diag:
            try:
                if debug_dir is None:
                    debug_dir = _reports_debug_dir()
                fpath = debug_dir / f"kb-fail-diag-{command_id}.json"
                fpath.write_text(
                    json.dumps(fail_diag, indent=2, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
                out["fail_diag_path"] = str(fpath)
            except (OSError, TypeError, ValueError):
                pass

    return out


def _harvest_fail_fields_from_events(cmd: dict[str, Any]) -> None:
    """Copy diagnosis fields from events onto result when the terminal payload is thin."""
    result = cmd.get("result")
    if not isinstance(result, dict):
        result = {}
        cmd["result"] = result
    last_delta: dict[str, Any] | None = None
    for ev in reversed(cmd.get("events") or []):
        if not isinstance(ev, dict):
            continue
        payload = ev.get("payload")
        if not isinstance(payload, dict):
            continue
        if last_delta is None and ev.get("type") == EventType.DELTA:
            last_delta = payload
        for key in _HARVEST_KEYS:
            if result.get(key) in (None, "", {}) and payload.get(key) not in (None, ""):
                result[key] = payload[key]
    if last_delta is not None and "last_delta" not in result:
        result["last_delta"] = {
            k: v
            for k, v in last_delta.items()
            if k not in ("debug_html", "composer_text")
        }


def _snapshot_browsers(client: httpx.Client | None, command_id: str) -> str | None:
    """Best-effort GET /ext/browsers snapshot into reports/_debug/."""
    if client is None:
        return None
    try:
        r = client.get("/ext/browsers")
        r.raise_for_status()
        body = r.json()
        debug_dir = _reports_debug_dir()
        path = debug_dir / f"kb-browsers-{command_id}.json"
        path.write_text(
            json.dumps(body, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        return str(path)
    except Exception:
        return None


def _copy_build_meta(command_id: str) -> str | None:
    """Best-effort copy of extension dist/build-meta.json into reports/_debug/."""
    try:
        src = _BUILD_META_SRC
        if not src.is_file():
            return None
        debug_dir = _reports_debug_dir()
        path = debug_dir / f"kb-build-meta-{command_id}.json"
        shutil.copy2(src, path)
        return str(path)
    except OSError:
        return None


def _apply_debug_spill(
    cmd: dict[str, Any],
    *,
    client: httpx.Client | None = None,
    evidence_pack: bool = False,
) -> dict[str, Any]:
    """Deep-copy command blob; spill debug_html (and query-fail evidence) under result."""
    command_id = str(cmd.get("id") or "unknown")
    out = json.loads(json.dumps(cmd, ensure_ascii=False))
    if evidence_pack:
        _harvest_fail_fields_from_events(out)
    result = out.get("result")
    if isinstance(result, dict):
        out["result"] = _spill_debug_html_in_dict(
            result, command_id, evidence_pack=evidence_pack
        )
        result = out["result"]
    else:
        result = {}
        out["result"] = result
    if evidence_pack:
        browsers_path = _snapshot_browsers(client, command_id)
        if browsers_path:
            result["browsers_json_path"] = browsers_path
        build_path = _copy_build_meta(command_id)
        if build_path:
            result["build_meta_path"] = build_path
    return out


def _echo_json(obj: Any, *, command_id: str | None = None) -> None:
    """Print one JSON line; spill debug_html / fail evidence from event payloads."""
    try:
        to_print = obj
        if (
            command_id
            and isinstance(obj, dict)
            and isinstance(obj.get("payload"), dict)
        ):
            payload = obj["payload"]
            ev_type = str(obj.get("type") or "")
            fail_event = ev_type in _FAIL_EVENT_TYPES
            html = payload.get("debug_html")
            should_spill = (isinstance(html, str) and html) or (
                fail_event and _payload_has_spill_fields(payload)
            )
            if should_spill:
                spilled = dict(obj)
                spilled["payload"] = _spill_debug_html_in_dict(
                    payload, command_id, evidence_pack=fail_event
                )
                to_print = spilled
        click.echo(json.dumps(to_print, ensure_ascii=False))
    except BrokenPipeError:
        return
    except OSError as e:
        if getattr(e, "errno", None) == 32:  # EPIPE
            return
        raise


def _cancel(client: httpx.Client, command_id: str) -> None:
    try:
        client.post(f"/ext/commands/{command_id}/cancel")
    except Exception:
        pass


def _result_has_fail_diag(cmd: dict[str, Any] | None) -> bool:
    if not isinstance(cmd, dict):
        return False
    result = cmd.get("result")
    if isinstance(result, dict) and isinstance(result.get("fail_diag"), dict) and result["fail_diag"]:
        return True
    for ev in reversed(cmd.get("events") or []):
        if not isinstance(ev, dict):
            continue
        payload = ev.get("payload")
        if isinstance(payload, dict) and isinstance(payload.get("fail_diag"), dict) and payload["fail_diag"]:
            return True
    return False


def _await_late_fail_diag(
    client: httpx.Client, command_id: str, last: dict[str, Any]
) -> dict[str, Any]:
    """After a wall-clock timeout, give the extension a short window to attach fail_diag."""
    if last.get("status") not in _FAIL_STATUSES:
        return last
    if _result_has_fail_diag(last):
        return last
    # Timeout salvage can take ~25s plus evidence capture; error/cancel stay short.
    status = last.get("status")
    if status == CommandStatus.TIMEOUT:
        wait_s = 30.0
    elif status == CommandStatus.CANCELLED:
        wait_s = 15.0
    else:
        wait_s = 6.0
    deadline = time.monotonic() + wait_s
    latest = last
    while time.monotonic() < deadline:
        _gauss_sleep(0.35, 0.08, 0.15, 0.6)
        try:
            r = client.get(f"/ext/commands/{command_id}")
        except Exception:
            break
        if not r.is_success:
            break
        latest = r.json()
        if _result_has_fail_diag(latest):
            return latest
    return latest


def _wait_stream(
    client: httpx.Client,
    command_id: str,
    *,
    print_events: bool = True,
) -> dict[str, Any]:
    after = 0
    last: dict[str, Any] | None = None
    cancelled = {"flag": False}

    def _on_cancel(signum: int, frame: Any) -> None:  # noqa: ARG001
        cancelled["flag"] = True
        _cancel(client, command_id)

    prev_int = signal.signal(signal.SIGINT, _on_cancel)
    prev_term = None
    if hasattr(signal, "SIGTERM"):
        prev_term = signal.signal(signal.SIGTERM, _on_cancel)
    try:
        while True:
            if cancelled["flag"]:
                # Give broker a moment to mark cancelled; then return current state.
                _gauss_sleep(0.32, 0.08, 0.12, 0.6)
                r = client.get(f"/ext/commands/{command_id}")
                if r.is_success:
                    last = r.json()
                    if last.get("status") in TERMINAL:
                        return _await_late_fail_diag(client, command_id, last)
                _cancel(client, command_id)
                r2 = client.get(f"/ext/commands/{command_id}")
                if r2.is_success:
                    return _await_late_fail_diag(client, command_id, r2.json())
                return _await_late_fail_diag(
                    client,
                    command_id,
                    {
                        "id": command_id,
                        "status": CommandStatus.CANCELLED,
                        "error": "cancelled by client",
                        "result": {"error": "cancelled by client", "cancelled": True},
                    },
                )

            r = client.get(f"/ext/commands/{command_id}/wait", params={"timeout_s": 30})
            if r.status_code == 404:
                raise click.ClickException("command not found")
            r.raise_for_status()
            last = r.json()
            # Refetch with cursor for incremental print
            r2 = client.get(f"/ext/commands/{command_id}", params={"after_seq": after})
            if r2.is_success:
                for ev in r2.json().get("events") or []:
                    after = max(after, int(ev.get("seq") or 0))
                    if print_events:
                        _echo_json(ev, command_id=command_id)
            status = last.get("status")
            if status in TERMINAL:
                return _await_late_fail_diag(client, command_id, last)
            _gauss_sleep(0.22, 0.06, 0.08, 0.45)
    finally:
        signal.signal(signal.SIGINT, prev_int)
        if prev_term is not None and hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, prev_term)


def _store_path_hint(logical_path: str) -> str:
    """Logical gemini/{id}.md → on-disk content/{path}.json under data_dir."""
    safe = str(logical_path or "").lstrip("/")
    return f"content/{safe}.json"


@click.group()
@click.option("--url", default=DEFAULT_URL, show_default=True, envvar="KB_URL")
@click.pass_context
def main(ctx: click.Context, url: str) -> None:
    """Remote-control Gemini via a running knowledge-base server + extension."""
    ctx.ensure_object(dict)
    ctx.obj["url"] = url


@main.command("browsers")
@click.pass_context
def browsers_cmd(ctx: click.Context) -> None:
    """List connected extension browsers."""
    try:
        with _client(ctx.obj["url"]) as client:
            r = client.get("/ext/browsers")
            r.raise_for_status()
            body = r.json()
    except Exception as exc:
        click.echo(
            "kb-cli: cannot reach kb serve "
            f"({ctx.obj['url']}). Ensure a single `kb serve` on :9099. ({exc})",
            err=True,
        )
        raise SystemExit(1) from exc
    browsers = body.get("browsers") if isinstance(body, dict) else None
    if isinstance(browsers, list) and not browsers:
        click.echo(
            "kb-cli: server is up but no extension browsers are registered. "
            "Set the popup KB URL to http://127.0.0.1:9099 and reload unpacked "
            "extension/gemini-kb/dist.",
            err=True,
        )
    click.echo(json.dumps(body, indent=2, ensure_ascii=False))


@main.command("query")
@click.argument("text")
@click.option("--conversation-id", default=None)
@click.option(
    "--model",
    default=None,
    help=(
        "Unlocked picker label or short case-insensitive core "
        "(e.g. argon, flash-lite); optionally MODEL:effort "
        "(effort only if list-models shows it for that model)."
    ),
)
@click.option("--timeout", "timeout_s", default=180, type=int, show_default=True)
@click.option("--browser-id", default=None)
@click.option("--account", default=None)
@click.option(
    "--final-json",
    is_flag=True,
    default=False,
    help="Print one JSON object (terminal command blob) instead of NDJSON events.",
)
@click.option(
    "--debug",
    is_flag=True,
    default=False,
    help="Fail fast on DOM misses; attach live page HTML for agent inspection.",
)
@click.option(
    "--image",
    "image_paths",
    multiple=True,
    type=click.Path(path_type=str),
    help="Attach an image file (png/jpeg/webp/gif). Repeatable.",
)
@click.option(
    "--paste-clipboard-image",
    is_flag=True,
    default=False,
    help="Attach the current OS clipboard image (Linux: wl-paste / xclip).",
)
@click.pass_context
def query_cmd(
    ctx: click.Context,
    text: str,
    conversation_id: str | None,
    model: str | None,
    timeout_s: int,
    browser_id: str | None,
    account: str | None,
    final_json: bool,
    debug: bool,
    image_paths: tuple[str, ...],
    paste_clipboard_image: bool,
) -> None:
    """Post a message in a Gemini thread and stream events until generation ends."""
    params: dict[str, Any] = {"text": text, "timeout_s": timeout_s}
    if conversation_id:
        params["conversation_id"] = conversation_id
    if model:
        m, effort = parse_model_spec(model)
        params["model"] = m
        params["effort"] = effort
    if browser_id:
        params["browser_id"] = browser_id
    if account:
        params["account"] = account
    if debug:
        params["debug"] = True
    images = _collect_query_images(image_paths, paste_clipboard_image)
    if images:
        params["images"] = images

    with _client(ctx.obj["url"]) as client:
        cmd = _enqueue(client, CommandKind.QUERY, params)
        result = _wait_stream(client, cmd["id"], print_events=not final_json)
        fail = result.get("status") in _FAIL_STATUSES
        result = _apply_debug_spill(
            result,
            client=client if fail else None,
            evidence_pack=fail,
        )
    status = result.get("status")
    # Always print terminal blob for --final-json, or on --debug failure (path to HTML).
    # Query fail + --final-json includes fail_diag and spill path keys.
    if final_json or (debug and status in _FAIL_STATUSES):
        click.echo(json.dumps(result, indent=2, ensure_ascii=False))
    if status in _FAIL_STATUSES:
        raise SystemExit(1)
    # Surface model auto-switch clearly on stderr summary
    payload = result.get("result") or {}
    if payload.get(EventType.MODEL_CHANGED):
        try:
            click.echo(
                f"# {EventType.MODEL_CHANGED} requested={payload.get('model_requested')} "
                f"actual={payload.get('model_actual')}",
                err=True,
            )
        except BrokenPipeError:
            pass


@main.command("list-models")
@click.option("--conversation-id", default=None)
@click.option("--browser-id", default=None)
@click.option("--account", default=None)
@click.option("--timeout", "timeout_s", default=60, type=int, show_default=True)
@click.option(
    "--final-json",
    is_flag=True,
    default=False,
    help="Accepted for script parity with query; list-models already prints one JSON object.",
)
@click.option(
    "--debug",
    is_flag=True,
    default=False,
    help="Single scrape attempt; attach page HTML when model picker misses.",
)
@click.pass_context
def list_models_cmd(
    ctx: click.Context,
    conversation_id: str | None,
    browser_id: str | None,
    account: str | None,
    timeout_s: int,
    final_json: bool,
    debug: bool,
) -> None:
    """List unlocked Gemini models/efforts from the live picker."""
    _ = final_json  # flag accepted; output is already one JSON object
    params: dict[str, Any] = {"timeout_s": timeout_s}
    if conversation_id:
        params["conversation_id"] = conversation_id
    if browser_id:
        params["browser_id"] = browser_id
    if account:
        params["account"] = account
    if debug:
        params["debug"] = True

    with _client(ctx.obj["url"]) as client:
        cmd = _enqueue(client, CommandKind.LIST_MODELS, params)
        result = _wait_stream(client, cmd["id"], print_events=False)
    result = _apply_debug_spill(result)
    if result.get("status") in _FAIL_STATUSES:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False), err=True)
        raise SystemExit(1)
    body = result.get("result") or {}
    models = body.get("models")
    out: dict[str, Any] = {
        "models": models if models is not None else body,
        "locked": body.get("locked") or [],
        "account": body.get("account"),
        "conversation_id": body.get("conversation_id"),
    }
    # Scrape hint only — not permission; agents must use models[].efforts.
    # Prefer top-level; fall back to debug when content.js hasn't been reloaded yet.
    thinking = body.get("thinking_levels")
    if thinking is None and isinstance(body.get("debug"), dict):
        thinking = body["debug"].get("thinking_levels")
    if thinking is not None:
        out["thinking_levels"] = thinking
    if body.get("debug") is not None:
        out["debug"] = body.get("debug")
    click.echo(json.dumps(out, indent=2, ensure_ascii=False))


@main.command("page-html")
@click.option("--conversation-id", default=None)
@click.option(
    "--selector",
    default=None,
    help="CSS selector override; default = user-query/model-response turns.",
)
@click.option(
    "--max-chars",
    default=None,
    type=int,
    help="Optional hard ceiling after targeting (omit for full turn dump).",
)
@click.option("-o", "--out", "out_path", default=None, type=click.Path(dir_okay=False), help="Write HTML to file.")
@click.option("--browser-id", default=None)
@click.option("--account", default=None)
@click.option("--timeout", "timeout_s", default=60, type=int, show_default=True)
@click.pass_context
def page_html_cmd(
    ctx: click.Context,
    conversation_id: str | None,
    selector: str | None,
    max_chars: int | None,
    out_path: str | None,
    browser_id: str | None,
    account: str | None,
    timeout_s: int,
) -> None:
    """Dump live Gemini chat HTML for debugging (turns by default)."""
    params: dict[str, Any] = {"timeout_s": timeout_s}
    if max_chars is not None:
        params["max_chars"] = max_chars
    if conversation_id:
        params["conversation_id"] = conversation_id
    if selector:
        params["selector"] = selector
    if browser_id:
        params["browser_id"] = browser_id
    if account:
        params["account"] = account

    with _client(ctx.obj["url"]) as client:
        cmd = _enqueue(client, CommandKind.PAGE_HTML, params)
        result = _wait_stream(client, cmd["id"], print_events=False)
    if result.get("status") in _FAIL_STATUSES:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False), err=True)
        raise SystemExit(1)
    payload = dict(result.get("result") or {})
    html = payload.pop("html", "") or ""
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(html)
        payload["out"] = out_path
        payload["html_chars"] = len(html)
        click.echo(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        payload["html"] = html
        click.echo(json.dumps(payload, indent=2, ensure_ascii=False))


@main.command("search")
@click.option(
    "--source",
    "sources",
    multiple=True,
    type=click.Choice([s.value for s in SearchSource], case_sensitive=False),
    help="Repeatable. Default: both.",
)
@click.option("-q", "--query", default=None)
@click.option("--conversation-id", default=None, help="If set, search messages in that thread.")
@click.option("--limit", default=20, show_default=True, type=int)
@click.option("--offset", default=0, show_default=True, type=int)
@click.option("--account", default=None)
@click.option("--browser-id", default=None)
@click.option("--timeout", "timeout_s", default=120, type=int, show_default=True)
@click.pass_context
def search_cmd(
    ctx: click.Context,
    sources: tuple[str, ...],
    query: str | None,
    conversation_id: str | None,
    limit: int,
    offset: int,
    account: str | None,
    browser_id: str | None,
    timeout_s: int,
) -> None:
    """Search conversations (or messages when --conversation-id is set)."""
    params: dict[str, Any] = {
        "limit": limit,
        "offset": offset,
        "timeout_s": timeout_s,
        "sources": list(sources)
        if sources
        else [SearchSource.CACHE, SearchSource.GEMINI_LIVE],
    }
    if query:
        params["query"] = query
    if conversation_id:
        params["conversation_id"] = conversation_id
    if account:
        params["account"] = account
    if browser_id:
        params["browser_id"] = browser_id

    with _client(ctx.obj["url"]) as client:
        cmd = _enqueue(client, CommandKind.SEARCH, params)
        # Cache-only may already be done
        if cmd.get("status") in TERMINAL:
            body = cmd.get("result") or cmd
            _annotate_store_paths(body)
            click.echo(json.dumps(body, indent=2, ensure_ascii=False))
            if cmd.get("status") in _FAIL_STATUSES:
                raise SystemExit(1)
            return
        result = _wait_stream(client, cmd["id"], print_events=False)
    if result.get("status") in _FAIL_STATUSES:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False), err=True)
        raise SystemExit(1)
    body = result.get("result") or result
    _annotate_store_paths(body)
    click.echo(json.dumps(body, indent=2, ensure_ascii=False))


@main.command("conversations")
@click.option("--prefix", default="gemini/", show_default=True, help="Document path prefix.")
@click.option("--limit", default=50, show_default=True, type=int)
@click.option("--offset", default=0, show_default=True, type=int)
@click.pass_context
def conversations_cmd(
    ctx: click.Context,
    prefix: str,
    limit: int,
    offset: int,
) -> None:
    """List cached Gemini conversations from the KB store (not live browser)."""
    with _client(ctx.obj["url"]) as client:
        r = client.get("/docs", params={"prefix": prefix})
        r.raise_for_status()
        docs = r.json().get("docs") or []
    rows = []
    for d in docs[offset : offset + limit]:
        path = d.get("path") or ""
        meta = d.get("metadata") or {}
        cid = meta.get("conversation_id")
        if not cid and path.startswith("gemini/") and path.endswith(".md"):
            cid = path[len("gemini/") : -len(".md")]
        rows.append(
            {
                "conversation_id": cid,
                "title": meta.get("title"),
                "path": path,
                "store_path": _store_path_hint(path),
                "content_fingerprint": meta.get("content_fingerprint"),
                "block_count": d.get("block_count"),
                "ingest": meta.get("ingest"),
            }
        )
    click.echo(
        json.dumps(
            {
                "conversations": rows,
                "count": len(rows),
                "total": len(docs),
                "note": "Logical path is gemini/{id}.md; on disk under data_dir as content/{path}.json (e.g. ~/.kb/content/gemini/{id}.md.json).",
            },
            indent=2,
            ensure_ascii=False,
        )
    )


def _annotate_store_paths(body: dict[str, Any]) -> None:
    hits = body.get("hits")
    if not isinstance(hits, list):
        return
    for h in hits:
        if isinstance(h, dict) and h.get("path") and "store_path" not in h:
            h["store_path"] = _store_path_hint(h["path"])


if __name__ == "__main__":
    try:
        main(obj={})
    except BrokenPipeError:
        # Downstream closed stdout (e.g. head/tee); exit quietly.
        try:
            sys.stdout.close()
        except Exception:
            pass
        raise SystemExit(0)
