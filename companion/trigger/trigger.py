"""Explicit local source for the aamio n8n Trigger. No private message leaves this host."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import threading
import time

try:
    from aamio import __version__
    from aamio.client import DEFAULT_BOARD, DEFAULT_HOST, is_instance
    from aamio.contact import reply_address
    from aamio.crypto import b64url, check_message, hash_prefix, is_key, unb64url
    from aamio.runtime import Runtime
    from aamio.wake_webhook import check_url
except ImportError as error:
    sys.exit(f"Install aamio with python -m pip install -r requirements.txt ({error})")


def supported(version):
    """aamio 0.7.30 and later 0.7 releases. A new series can change what this listener builds on."""
    match = re.fullmatch(r"0\.7\.([0-9]+)", version)
    return bool(match) and int(match[1]) >= 30


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def configuration(path):
    if os.name != "nt" and path.stat().st_mode & 0o077:
        raise ValueError("private configuration required")
    def unique(items):
        if len(dict(items)) != len(items):
            raise ValueError("duplicate settings")
        return dict(items)

    data = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    if set(data) != {"webhook", "token", "allow"}:
        raise ValueError("unexpected settings")
    url, token, allow = data["webhook"], data["token"], data["allow"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
        raise ValueError("invalid token")
    if not isinstance(allow, list) or not 1 <= len(allow) <= 128 or not all(
        is_key(key) and b64url(unb64url(key)) == key for key in allow
    ):
        raise ValueError("require full public keys")
    parts = check_url(url)
    if (not re.fullmatch(r"[!-~]{1,4096}", url) or not parts.path.startswith("/")
            or any(char in url for char in ("@", "?", "#", "\\")) or parts.port == 0
            or parts.scheme == "http" and parts.hostname not in ("127.0.0.1", "::1")):
        raise ValueError("invalid webhook")
    return parts, token, frozenset(allow)


def not_ready(code, said):
    """Answers n8n gives before it looks at any workflow, so none has started."""
    return (code == 404  # the workflow is off, or n8n was restarted some seconds ago
            or code == 200 and said == b"n8n is starting up. Please wait"  # its database is being upgraded
            or code == 503 and b'"Database is not ready!"' in said)


def post(parts, token, event):
    """Retry only where no workflow can have started. A reply means HTTP acceptance at most."""
    connection = (http.client.HTTPSConnection if parts.scheme == "https"
                  else http.client.HTTPConnection)(parts.hostname, parts.port, timeout=10)
    connection.auto_open = False
    try:
        try:
            connection.connect()
        except OSError:
            return "queued"
        try:
            connection.request("POST", parts.path, json.dumps(event, separators=(",", ":")).encode(),
                               {"Content-Type": "application/json", "X-Aamio-Token": token})
            with connection.getresponse() as response:
                code, said = response.status, response.read(4096)
            if not_ready(code, said):
                print("No active workflow at this address yet. Trying again until the event expires.", file=sys.stderr)
                return "queued"
            if code in (200, 202, 204) and not said:  # the trigger answers with an empty body, a page is something else
                return "accepted"
            if code in (400, 401, 403, 405, 410, 413, 415, 422):
                return "refused"
            return "uncertain"
        except (http.client.HTTPException, OSError):
            return "uncertain"
    finally:
        connection.close()


class Events:
    """One process under the runtime's home lock, SQLite transactions across its threads."""

    def __init__(self, runtime, settings, source):
        self.rt = runtime
        self.parts, self.token, self.allowed = settings
        self.owner = runtime.keys.public
        self.context = digest(self.owner, self.parts.geturl(), sorted(self.allowed), source)
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.db = sqlite3.connect(Path(runtime.home) / "n8n-trigger.sqlite", check_same_thread=False)
        with self.db:
            self.db.execute("CREATE TABLE IF NOT EXISTS cursor (address TEXT PRIMARY KEY, thread TEXT, seq INTEGER)")
            self.db.execute("""CREATE TABLE IF NOT EXISTS event (
                id TEXT PRIMARY KEY, kind TEXT, prefix TEXT, reference TEXT, deadline INTEGER,
                context TEXT, status TEXT, attempt INTEGER DEFAULT 0, due INTEGER DEFAULT 0)""")
            self.db.execute("CREATE INDEX IF NOT EXISTS todo ON event(status, due)")
            # A process may have died after a POST, even before the response arrived.
            self.db.execute("UPDATE event SET status='uncertain' WHERE status='sending'")
            self.db.execute("UPDATE event SET status='held' WHERE status='queued' AND context<>?", (self.context,))

    def enqueue(self, kind, sender, reference, deadline):
        event_id = digest(1, kind, self.owner, sender, reference)
        self.db.execute("""INSERT OR IGNORE INTO event(id,kind,prefix,reference,deadline,context,status)
                           VALUES(?,?,?,?,?,?,'queued')""",
                        (event_id, kind, hash_prefix(sender), reference, deadline, self.context))

    def poke(self, shown):
        # The SDK saves a poke and its cursor atomically before calling this hook.
        # The board checked the signature on creation. Its feed omits that proof.
        rid = shown["id"]
        if not isinstance(rid, str) or not re.fullmatch("[a-z2-7]{20}", rid):
            return
        record = self.rt.pokes.record(rid, live=True)
        now = int(time.time())
        if (record and record["key"] in self.allowed and reply_address(record.get("w"))
                and type(record["expire_at"]) is int and now < record["expire_at"] <= now + 3600):
            with self.lock, self.db:
                self.enqueue("poke", record["key"], rid, record["expire_at"])
            self.ready.set()

    def inbox(self, channel, wait=0):
        """Read a thread without moving the normal aamio reader's cursor or publishing presence."""
        if channel.muted or channel.expire_at <= time.time():
            return
        addr = digest(self.owner, channel.w)
        with self.lock:
            previous, after = self.db.execute("SELECT thread,seq FROM cursor WHERE address=?",
                                               (addr,)).fetchone() or (None, 0)
        status, page = self.rt.client.read(channel.w, channel.read_key, after, wait, limit=50, timeout=wait + 12)
        if status == 410 or status == 200 and isinstance(page, dict) and page.get("exists") is False:
            channel.gone = True
            raise RuntimeError("thread unavailable")
        if status != 200 or not isinstance(page, dict) or not isinstance(page.get("messages"), list):
            raise RuntimeError("invalid inbox response")
        thread = page.get("instance")
        expiry = page.get("expire_at")
        if (not is_instance(thread) or type(expiry) is not int or expiry <= time.time()
                or page.get("too_large")):
            raise RuntimeError("unidentified thread")
        with self.lock, self.db:
            if after and (thread != previous or page.get("reset")):
                # Fetch the replacement from zero, even if it has already passed our cursor.
                self.db.execute("DELETE FROM cursor WHERE address=?", (addr,))
                return
            for message in page["messages"]:
                seq = message.get("seq") if isinstance(message, dict) else None
                if type(seq) is not int or not after < seq <= 2**63 - 1:
                    raise RuntimeError("invalid sequence")
                after = seq
                sender = message.get("from")
                if not isinstance(sender, str) or sender not in self.allowed:
                    continue
                valid, _, ref = check_message(channel.w, message)
                if valid and message.get("verified") is True:
                    try:
                        self.rt.keys.open(sender, message["body"])
                    except Exception:
                        continue  # Plaintext, wrong recipient or unreadable envelope.
                    self.enqueue("message", sender, ref, min(expiry, channel.expire_at))
            self.db.execute("INSERT OR REPLACE INTO cursor VALUES(?,?,?)", (addr, thread, after))
        self.ready.set()

    def dispatch(self):
        """Claim before the network call. An ambiguous loss never requeues the event."""
        now = int(time.time())
        with self.lock, self.db:
            self.db.execute("UPDATE event SET status='expired' WHERE status='queued' AND deadline<=?", (now,))
            row = self.db.execute("""SELECT id,kind,prefix,attempt FROM event
                                   WHERE status='queued' AND due<=? ORDER BY rowid LIMIT 1""", (now,)).fetchone()
            if not row:
                return None
            event_id, kind, prefix, attempt = row
            self.db.execute("UPDATE event SET status='sending' WHERE id=?", (event_id,))
        status = post(self.parts, self.token, {"version": 1, "event_id": event_id, "kind": kind,
                                             "sender_prefix": prefix, "verified": kind == "message"})
        due = int(time.time()) + min(60, 2 ** min(attempt + 1, 6))
        with self.lock, self.db:
            self.db.execute("UPDATE event SET status=?,attempt=attempt+1,due=? WHERE id=?", (status, due, event_id))
        print(json.dumps({"event_id": event_id, "status": status}), flush=True)
        return status


def listen(ev, source, publish):
    rt = ev.rt
    stop = threading.Event()
    workers = []

    def worker(target):
        def guarded():
            try:
                target()
            except Exception as error:
                print("Source failed.", type(error).__name__, file=sys.stderr)
            finally:
                stop.set()
                ev.ready.set()
        workers.append(threading.Thread(target=guarded))

    def keep_poke(shown):
        # The SDK can recover connectivity errors automatically. Local persistence
        # failures need a restart that rescans its atomically saved live records.
        try:
            ev.poke(shown)
        except Exception:
            stop.set()
            ev.ready.set()
            raise

    def messages():
        while not stop.is_set():
            try:
                if publish:
                    rt.ensure_inbox()
                    if rt.publish_presence() is False:
                        print("Presence failed. Retrying with SDK backoff.", file=sys.stderr)
                current = rt.channels.get("inbox")
                if not current or current.muted or current.expire_at <= time.time() or current.gone:
                    return
                for name, channel in list(rt.channels.items()):
                    if re.fullmatch(r"inbox-\d+(-\d+)?", name) and not channel.gone:
                        ev.inbox(channel)
                ev.inbox(current, wait=10)
            except (OSError, RuntimeError):
                active = rt.channels.get("inbox")
                if active is not None and active.gone and not publish:
                    return
                print("Inbox unavailable. Retrying.", file=sys.stderr)
                stop.wait(5)
            stop.wait(0.25)

    if source in ("poke", "both"):
        if not rt.pokes.listening():
            raise ValueError("poke listening was disabled")
        for shown in rt.pokes.live():
            ev.poke(shown)
        worker(lambda: rt.pokes.run(stop, keep_poke))
    if source in ("message", "both"):
        worker(messages)
    try:
        for thread in workers:
            thread.start()
        while True:
            ev.ready.clear()
            if ev.dispatch() is None:
                if stop.is_set() or not all(thread.is_alive() for thread in workers):
                    print("Source stopped. Check inbox expiry and board support.", file=sys.stderr)
                    return 2
                ev.ready.wait(1)
    finally:
        stop.set()
        for thread in workers:
            if thread.ident is not None:
                thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", required=True, type=Path)
    parser.add_argument("--source", choices=["message", "poke", "both"], default="message")
    parser.add_argument("--renew-and-publish", action="store_true", help="opt in to inbox renewal and presence")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true")
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--status", action="store_true")
    mode.add_argument("--lookup", metavar="EVENT_ID")
    args = parser.parse_args()
    if args.status or args.lookup is not None:
        path = (args.home / "n8n-trigger.sqlite").resolve()
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            if args.status:
                print(json.dumps(dict(db.execute("SELECT status,count(*) FROM event GROUP BY status"))))
            else:
                record = db.execute("SELECT kind,reference,status FROM event WHERE id=?", (args.lookup,)).fetchone()
                if not record:
                    return 1
                print(json.dumps(dict(zip(("kind", "reference", "status"), record))))
        finally:
            db.close()
        return 0
    if args.renew_and_publish and args.source == "poke":
        parser.error("no inbox or presence for a poke-only listener")
    if not supported(__version__):
        parser.error(f"use aamio 0.7.30 or a later 0.7 release. Installed is {__version__}")
    if not (args.home / "key").is_file():
        parser.error("use an existing dedicated home")
    settings = configuration(args.home / "n8n-trigger.json")
    if args.check:
        print("Configuration shape OK. No connection attempted.")
        return 0
    rt = Runtime(home=str(args.home), host=DEFAULT_HOST, archive=False)
    try:
        if rt.client.board != DEFAULT_BOARD:
            raise ValueError("board override unsupported")
        events = Events(rt, settings, args.source)
        try:
            return listen(events, args.source, args.renew_and_publish)
        finally:
            events.db.close()
    finally:
        rt.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as error:
        print("Trigger stopped. Check the dedicated home, configuration and database.",
              type(error).__name__, file=sys.stderr)
        sys.exit(2)
