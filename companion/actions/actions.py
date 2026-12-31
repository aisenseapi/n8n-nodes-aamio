"""Self-hosted, one operation at a time. Keep file authority on the local host."""
import argparse
import base64
from contextlib import closing, redirect_stdout, redirect_stderr
import hashlib
import hmac
import importlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile
import time

SLOT = re.compile(r"[a-z][a-z0-9-]{0,47}")
TOKEN = re.compile(r"[0-9a-f]{64}")
LIMIT = 16384
TIMEOUT = 30
# The first release of each series that this program was tried with. A new series can change what it builds on.
SINCE = {"aamio": ("0.7", 30), "aamio_files": ("0.5", 2)}


def require(ok):
    if not ok:
        raise ValueError("Invalid request or policy")


def unique(items):
    value = dict(items)
    require(len(value) == len(items))
    return value


def parse(data):
    obj = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique)
    require(isinstance(obj, dict))
    return obj


def installed(name):
    """Refuse any other release here, before a slot is claimed for work that cannot be done."""
    series, first = SINCE[name]
    try:
        version = importlib.import_module(name).__version__
    except ImportError:
        version = ""
    match = re.fullmatch(r"([0-9]+\.[0-9]+)\.([0-9]+)", version)
    if not match or match[1] != series or int(match[2]) < first:
        package = name.replace("_", "-")
        found = f"Installed is {version}" if version else "It is not installed"
        raise ValueError(f"use {package} {series}.{first} or a later {series} release. {found}")


def policy(root):
    slots = parse((root / "policy.json").read_bytes())
    for slot, rule in slots.items():
        require(SLOT.fullmatch(slot) and isinstance(rule, dict))
        require(set(rule) - {"reply_to"} == {"action", "key", "name", "sha256", "channel", "publish_presence"})
        require(rule["action"] in ("send", "receive"))
        if "reply_to" in rule:
            require(rule["action"] == "send" and isinstance(rule["reply_to"], str)
                    and re.fullmatch(r"[a-z2-7]{20}", rule["reply_to"]))
        require(all(isinstance(rule[x], str) for x in ("key", "name", "sha256", "channel")))
        require(re.fullmatch(r"[a-zA-Z0-9_-]{43}", rule["key"]))
        raw = base64.urlsafe_b64decode(rule["key"] + "=")
        require(base64.urlsafe_b64encode(raw).decode()[:-1] == rule["key"])
        name = rule["name"]
        require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}", name) and not name.endswith("."))
        require(not re.match(r"(?i)^(con|aux|prn|nul|com[0-9]|lpt[0-9])(?:\.|$)", name))
        require(TOKEN.fullmatch(rule["sha256"]))
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}", rule["channel"]))
        require(rule["publish_presence"] is (rule["channel"] == "inbox"))
    return slots


def checked_file(path, digest):
    # Only read from a trusted, operator-owned directory. Snapshot the approved bytes.
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= LIMIT)
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    require(len(data) <= LIMIT and hashlib.sha256(data).hexdigest() == digest)
    return data


def guide_result(root):
    installed("aamio")
    from aamio import guide
    result = guide.verify(str(root / "home"), everything=True)
    if result["status"] != "verified":
        return result["status"], {}
    files = result["files"]
    require(len(files) == 6 and all(item["status"] == "verified" for item in files.values()))
    require(result["history"]["saved"] is True)
    return "verified", {
        "revision": result["revision"], "package_id": result["package_id"],
        "valid_until": result["valid_until"], "files_verified": len(files),
        "dns_matching": result["dns"]["matching"],
        "signatures_valid": result["signatures"]["valid"],
        "verifyum": result["verifyum"]["status"],
    }


def send_or_receive(root, rule):
    # Use the same protocol implementation as the CLI, without an alias fallback.
    installed("aamio")
    installed("aamio_files")
    from aamio import addons
    from aamio.runtime import Runtime
    from aamio_files import transfer as api
    home = root / "home"
    folder = root / rule["action"]
    for directory in (home, folder):
        require(directory.resolve(strict=True) == directory and directory.is_dir())
    require((home / "key").is_file())
    require([mod.NAME for mod in addons.loaded(str(home))] == ["files"])
    path = folder / rule["name"]
    sending = rule["action"] == "send"
    if sending:
        data = checked_file(path, rule["sha256"])
    elif os.path.lexists(path):
        return "destination_occupied"

    rt = Runtime(home=str(home))
    try:
        key, label = rule["key"], rule["channel"]
        if not rt.partner_by_key(key) or rt._bound_partner(key) is not None:
            return "partner_unavailable"
        if label == "inbox" and rule["publish_presence"] is True:
            channel = rt.ensure_inbox()
            rt.publish_presence(force=True)
        else:
            channel = rt.channels.get(label)
            if not channel or channel.label != label or channel.gone or channel.muted or channel.expire_at <= time.time():
                return "channel_unavailable"
        link = api.Link(rt, key, channel, TIMEOUT, address=rule.get("reply_to"))
        require(link.key == key)
        addon = api.Addon(home)
        if sending:
            with tempfile.TemporaryDirectory(dir=root) as stage:
                copy = Path(stage) / path.name
                copy.write_bytes(data)
                ok = api.send_file(link, addon, copy, TIMEOUT, provider="off")
                return "peer_saved" if ok else "declined"
        conditions = f"name={path.name},sha256={rule['sha256']},max-bytes={LIMIT}"
        rules = api.accept_rules.parse_rules([conditions])
        ok = api.receive_file(link, addon, folder, TIMEOUT, rules=rules, provider="off")
        if not ok:
            return "declined"
        checked_file(path, rule["sha256"])
        return "saved_local"
    except api.ChannelGone:
        return "channel_ended"
    except api.Refused:
        return "refused"
    finally:
        rt.release()


def result(action, status, **details):
    ok = status in {"guide": {"verified"}, "send": {"peer_saved"}, "receive": {"saved_local"}}.get(action, ())
    return {"action": action, "status": status, "ok": ok, **details}


def run_slot(root, slot, rule):
    # Commit the claim before touching the SDK. A crash leaves an unknown, never a retry.
    fingerprint = hashlib.sha256(json.dumps(rule, sort_keys=True).encode()).hexdigest()
    with closing(sqlite3.connect(root / "ledger.sqlite3")) as db:
        db.execute("PRAGMA synchronous=FULL")
        db.execute("CREATE TABLE IF NOT EXISTS attempts (slot TEXT PRIMARY KEY, fingerprint TEXT, status TEXT)")
        with db:
            fresh = db.execute("INSERT OR IGNORE INTO attempts VALUES (?, ?, 'unknown')",
                               (slot, fingerprint)).rowcount == 1
        if fresh:
            try:
                status = send_or_receive(root, rule)
            except Exception:
                status = "unknown"
            with db:
                db.execute("UPDATE attempts SET status=? WHERE slot=?", (status, slot))
        else:
            saved, status = db.execute("SELECT fingerprint, status FROM attempts WHERE slot=?", (slot,)).fetchone()
            if saved != fingerprint:
                status = "slot_conflict"
    return result(rule["action"], status, slot=slot, replayed=not fresh)


def dispatch(root, request):
    with open(os.devnull, "w", encoding="utf-8") as sink, redirect_stdout(sink), redirect_stderr(sink):
        if request == {"action": "guide"}:
            try:
                status, details = guide_result(root)
                return result("guide", status, **details)
            except Exception:
                return result("guide", "unavailable")
        if set(request) != {"action", "slot"} or not isinstance(request["slot"], str):
            return result("none", "invalid_request")
        slot = request["slot"]
        try:
            rule = policy(root).get(slot)
            if not rule or rule["action"] != request["action"]:
                return result("none", "not_permitted")
            return run_slot(root, slot, rule)
        except Exception:
            return result("none", "unknown")


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *args):
        pass

    def answer(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        hosts = self.headers.get_all("Host", [])
        tokens = self.headers.get_all("Authorization", [])
        permitted = (self.path == "/v1/actions" and hosts == [f"127.0.0.1:{self.server.server_port}"]
                     and "Origin" not in self.headers and len(tokens) == 1
                     and hmac.compare_digest(tokens[0].encode("latin-1"), self.server.authorization))
        # Closing a TCP socket with unread data can reset a small 400/403 response on Windows.
        # Consume only a short, unambiguously framed body. No decoding or action before authorization.
        lengths = self.headers.get_all("Content-Length", [])
        body = None
        if ("Transfer-Encoding" not in self.headers and len(lengths) == 1
                and re.fullmatch(r"[1-9][0-9]{0,3}", lengths[0]) and int(lengths[0]) <= 4096):
            try:
                if not permitted:
                    self.request.settimeout(0.5)
                body = self.rfile.read(int(lengths[0]))
            except OSError:
                pass
        if not permitted:
            return self.answer(403, result("none", "forbidden"))
        try:
            require(body is not None and len(body) <= 999 and len(body) == int(lengths[0]))
            require(len(self.headers.get_all("Content-Type", [])) == 1 and self.headers.get_content_type() == "application/json")
            request = parse(body)
        except (ValueError, OSError, RecursionError):
            return self.answer(400, result("none", "invalid_request"))
        reply = dispatch(self.server.root, request)
        self.answer(200 if reply["ok"] else 409, reply)


def server(root, token, port=8734):
    require(TOKEN.fullmatch(token))
    listener = HTTPServer(("127.0.0.1", port), Handler)
    listener.root = root
    listener.authorization = ("Bearer " + token).encode()
    return listener


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("action", choices=("serve", "guide", "send", "receive"))
    parser.add_argument("slot", nargs="?")
    args = parser.parse_args()
    token = os.environ.pop("AAMIO_N8N_TOKEN", "")
    os.environ["PYTHONSAFEPATH"] = "1"
    root = args.root.resolve(strict=True)
    if not root.is_dir() or (args.slot is None) != (args.action in ("serve", "guide")):
        parser.error("Use a private directory and specify one slot only for send or receive.")
    try:
        installed("aamio")
        if args.slot or args.action == "serve" and (root / "policy.json").exists():
            installed("aamio_files")
    except ValueError as error:
        parser.error(str(error))
    if args.action == "serve":
        if not TOKEN.fullmatch(token):
            parser.error("Set AAMIO_N8N_TOKEN to 32 random bytes encoded as lowercase hex.")
        with server(root, token) as listener:
            listener.serve_forever()
    else:
        body = {"action": args.action}
        if args.slot:
            body["slot"] = args.slot
        reply = dispatch(root, body)
        print(json.dumps(reply))
        return 0 if reply["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
