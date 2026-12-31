"""Offline integration tests. The installed Python SDK, synthetic keys, loopback HTTP only."""
import contextlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
from pathlib import Path
import secrets
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from aamio.client import make_read_key, write_address
from aamio.crypto import Keys, sha256hex, thread_signing_input
from aamio.runtime import Channel, Runtime

import trigger


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.posts.append((self.path, self.headers, body))
        if self.server.code is None:
            return  # lost response after the body has been received
        self.send_response(self.server.code)
        if self.server.code == 307:
            self.send_header("Location", "/redirect")
        self.end_headers()
        self.wfile.write(self.server.says)

    def log_message(self, *args):
        pass


class TriggerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, args=(0.02,))
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/webhook/aamio"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join()
        cls.server.server_close()

    def setUp(self):
        self.assertTrue(trigger.supported(trigger.__version__), trigger.__version__)
        self.server.posts, self.server.code, self.server.says = [], 202, b""
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.rt = Runtime(home=str(self.home), archive=False)
        self.addCleanup(self.rt.close)
        # Only SDK call() and board watch fixtures below stand in for the remote services.
        no_network = patch.object(self.rt.client, "http", side_effect=AssertionError("unexpected service request"))
        no_network.start()
        self.addCleanup(no_network.stop)
        self.sender = Keys.generate()
        self.token = secrets.token_urlsafe(32)
        self.file = self.home / "n8n-trigger.json"
        self.config = dict(webhook=self.url, token=self.token, allow=[self.sender.public])
        self.write()
        self.restart()
        self.addCleanup(lambda: self.ev.db.close())
        self.now = int(time.time())
        read = make_read_key()
        self.channel = Channel("inbox", read, write_address(read), self.now + 600)
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def restart(self):
        if hasattr(self, "ev"):
            self.ev.db.close()
        self.ev = trigger.Events(self.rt, trigger.configuration(self.file), "both")

    def write(self, **changes):
        self.file.write_text(json.dumps(dict(self.config, **changes)), encoding="utf-8")
        self.file.chmod(0o600)

    def message(self, seq=1, sender=None, recipient=None, w=None, body=None):
        sender = sender or self.sender
        body = body or sender.seal(recipient or self.rt.keys.public, b'{"approved":true,"text":"private body"}')
        sig = sender.sign(thread_signing_input(w or self.channel.w, body))
        return {"seq": seq, "at": self.now, "from": sender.public, "verified": True,
                "body": body, "sha256": sha256hex(body), "sig": sig}

    def page(self, *items, **changes):
        page = dict(messages=list(items), instance="a"*16, expire_at=self.now + 600, exists=True)
        with patch.object(self.rt.client, "call", return_value=(200, dict(page, **changes))) as call:
            self.ev.inbox(self.channel)
        return call.call_args.args[1] if call.called else None

    def invitation(self, **changes):
        return dict({"id": "b"*20, "kind": "need", "tags": ["poke." + self.rt.keys.hash[:8]],
                     "key": self.sender.public, "w": self.channel.w, "expire_at": self.now + 300,
                     "title": "secret", "text": "private"}, **changes)

    def stream(self, items, callback):
        body = ""
        for index, (post, places) in enumerate(items, 1):
            data = json.dumps(dict(post=post, places=places))
            body += f"id: {index}\nevent: post\ndata: {data}\n\n"
        body += 'event: caught_up\ndata: {"next":10}\n\nevent: bye\ndata: {"reason":"limit"}\n\n'
        response = io.BytesIO(body.encode())
        with patch.object(self.rt.client, "board_watch_stream", return_value=(200, response, {})):
            end = self.rt.pokes._stream_once(threading.Event(), callback)
        self.assertEqual(end[:2], ("bye", "limit"))
        self.assertTrue(response.closed)

    def test_sealed_signed_message_webhook_is_metadata_only(self):
        msg = self.message()
        self.page(msg)
        self.assertEqual(self.ev.dispatch(), "accepted")
        path, headers, event = self.server.posts[0]
        self.assertEqual(path, "/webhook/aamio")
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["X-Aamio-Token"], self.token)
        self.assertEqual(event, dict(version=1, kind="message", sender_prefix=self.sender.hash[:8],
                                    verified=True, event_id=trigger.digest(1, "message", self.rt.keys.public,
                                                                          self.sender.public, msg["sha256"])))
        self.assertEqual(self.channel.after, 0)
        raw = (self.home / "n8n-trigger.sqlite").read_bytes()
        for value in (self.token, self.sender.public, self.channel.w, self.channel.read_key,
                      msg["body"], "private body", self.url):
            self.assertNotIn(value.encode(), raw)

    def test_unknown_plaintext_wrong_recipient_wrong_thread_and_bad_proof(self):
        self.page(self.message(1, sender=Keys.generate()), self.message(2, body="plaintext"),
                  self.message(3, recipient=Keys.generate().public), self.message(4, w="z"*20),
                  dict(self.message(5), sig="bad"), dict(self.message(6), sha256="0"*64),
                  dict(self.message(7), **{"from": None}))
        self.assertIsNone(self.ev.dispatch())
        self.assertEqual(self.server.posts, [])

    def test_cursor_restart_and_replay(self):
        msg = self.message()
        self.page(msg)
        self.restart()
        self.assertIn("/after/1", self.page(dict(msg, seq=2)))
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.restart()
        self.assertIn("/after/2", self.page(dict(msg, seq=3)))
        self.assertIsNone(self.ev.dispatch())
        self.assertEqual(len(self.server.posts), 1)

    def test_new_thread_same_address(self):
        first, second = self.message(), self.message()
        self.page(first)
        self.page(second, instance="b"*16)
        self.assertIn("/after/0", self.page(second, instance="b"*16))
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertIsNone(self.ev.dispatch())

    def test_invalid_page_rolls_back_cursor_and_queue(self):
        with self.assertRaises(RuntimeError):
            self.page(self.message(), self.message(1))
        self.assertIsNone(self.ev.dispatch())
        self.assertIn("/after/0", self.page(self.message()))

    def test_muted_or_expired_source_skipped(self):
        self.channel.muted = True
        self.assertIsNone(self.page(self.message()))
        self.channel.muted = False
        self.channel.expire_at = self.now
        self.assertIsNone(self.page(self.message()))
        self.assertIsNone(self.ev.dispatch())

    def test_poke_sse_and_no_claim_of_local_proof(self):
        self.stream([(self.invitation(), [0]), (self.invitation(), [0])], self.ev.poke)
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertIsNone(self.ev.dispatch())
        event = self.server.posts[0][2]
        self.assertEqual(event, dict(version=1, kind="poke", sender_prefix=self.sender.hash[:8],
                                    verified=False, event_id=trigger.digest(1, "poke", self.rt.keys.public,
                                                                           self.sender.public, "b"*20)))

    def test_sse_power_loss_between_cache_write_and_callback(self):
        self.stream([(self.invitation(), [0])], None)
        self.restart()
        for shown in self.rt.pokes.live():
            self.ev.poke(shown)
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertIsNone(self.ev.dispatch())

    def test_scope_door_and_mismatched_scope(self):
        first = self.rt.scope_add("lab", key="a"*26)
        second = self.rt.scope_add("door", key="b"*26)
        self.rt.pokes.set_door("door", True)
        self.stream([(self.invitation(scope=first["address"]), [2]),
                     (self.invitation(id="c"*20, scope=second["address"], tags=[]), [1]),
                     (self.invitation(id="d"*20, scope=first["address"]), [0])], self.ev.poke)
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertIsNone(self.ev.dispatch())

    def test_invalid_or_expired_pokes_are_filtered(self):
        self.stream([(self.invitation(id=letter*20, **fields), [0])
                     for letter, fields in zip("bcdefg", [dict(tags=["other"]), dict(key=Keys.generate().public),
                                                        dict(w="bad"), dict(expire_at=self.now - 10),
                                                        dict(kind="offer"), dict(expire_at=self.now + 10000)])],
                    self.ev.poke)
        self.assertIsNone(self.ev.dispatch())

    def test_non_streaming_board_fallback(self):
        stop = threading.Event()
        answer = dict(places=[dict(posts=[self.invitation()])], next=1, more=False)
        with patch.object(self.rt.client, "board_watch_stream", return_value=(406, {}, {})), \
                patch.object(self.rt.client, "board_watch", return_value=(200, answer)) as watch:
            def on_poke(shown):
                stop.set()
                self.ev.poke(shown)
            timer = threading.Timer(2, stop.set)
            timer.start()
            try:
                self.rt.pokes.run(stop, on_poke)
            finally:
                timer.cancel()
        self.assertEqual(watch.call_count, 1)
        self.assertEqual(self.ev.dispatch(), "accepted")

    def test_sse_reset_then_replay_deduplicated(self):
        self.stream([(self.invitation(), [0])], self.ev.poke)
        self.assertEqual(self.ev.dispatch(), "accepted")
        answer = io.BytesIO(b'event: reset\ndata: {}\n\nevent: bye\ndata: {}\n\n')
        with patch.object(self.rt.client, "board_watch_stream", return_value=(200, answer, {})):
            self.rt.pokes._stream_once(threading.Event(), self.ev.poke)
        self.assertEqual(self.rt.pokes._state()["cursor"], 0)
        self.stream([(self.invitation(), [0])], self.ev.poke)
        self.assertIsNone(self.ev.dispatch())
        self.assertEqual(len(self.server.posts), 1)

    def test_cli_and_normal_reader_cursor_are_independent(self):
        msg = self.message()
        self.rt.channels["inbox"] = self.channel
        self.rt.close()
        self.ev.db.close()
        argv = ["trigger.py", "--home", str(self.home)]
        page = dict(messages=[msg], instance="c"*16, expire_at=self.now + 600, exists=True)
        # End the listener by simulating a missing primary on the next poll.
        def get_page(method, path, *args, **kwargs):
            self.assertEqual(method, "GET")
            if "/after/0/" in path:
                return 200, page
            return 200, dict(messages=[], exists=False)
        with patch.object(trigger.sys, "argv", argv + ["--check"]):
            self.assertEqual(trigger.main(), 0)
        with patch.object(trigger.sys, "argv", argv + ["--run"]), \
                patch("aamio.client.AamioClient.call", side_effect=get_page), \
                patch("aamio.client.AamioClient.http", side_effect=AssertionError("unexpected network access")), \
                patch("aamio.runtime.Runtime.publish_presence") as presence, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(trigger.main(), 2)
            presence.assert_not_called()
        self.assertEqual(len(self.server.posts), 1)
        identifier = self.server.posts[0][2]["event_id"]
        for args, expected in ((["--lookup", identifier], dict(kind="message", reference=msg["sha256"], status="accepted")),
                               (["--status"], {"accepted": 1})):
            with patch.object(trigger.sys, "argv", argv + args), contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(trigger.main(), 0)
                self.assertEqual(json.loads(output.getvalue()), expected)
        saved = json.loads((self.home / "state.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["channels"][0]["after"], 0)

    def test_poke_only_session_does_not_open_inbox_or_publish_presence(self):
        with patch.object(self.rt.client, "board_watch_stream", return_value=(404, {}, {})), \
                patch.object(self.rt, "ensure_inbox") as renew, \
                patch.object(self.rt, "publish_presence") as publish, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(trigger.listen(self.ev, "poke", False), 2)
            renew.assert_not_called()
            publish.assert_not_called()

    def test_lost_response_redirect_server_failure_and_refusal_not_retried(self):
        for i, (code, outcome) in enumerate(((None, "uncertain"), (307, "uncertain"),
                                             (503, "uncertain"), (401, "refused")), 1):
            self.server.code = code
            self.page(self.message(i))
            self.assertEqual(self.ev.dispatch(), outcome)
            self.restart()
            self.assertIsNone(self.ev.dispatch())
            self.assertEqual(len(self.server.posts), i)

    def test_crash_during_post_no_second_delivery(self):
        self.page(self.message())
        with patch.object(trigger, "post", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.ev.dispatch()
        self.restart()
        self.assertIsNone(self.ev.dispatch())
        self.assertEqual(self.ev.db.execute("SELECT status FROM event").fetchone(), ("uncertain",))

    def test_connect_failure_safe_retry(self):
        self.page(self.message())
        with patch.object(trigger.http.client.HTTPConnection, "connect", side_effect=ConnectionRefusedError):
            self.assertEqual(self.ev.dispatch(), "queued")
        self.restart()
        self.assertIsNone(self.ev.dispatch())
        with patch("trigger.time.time", return_value=self.now + 20):
            self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertEqual(len(self.server.posts), 1)

    def test_no_active_workflow_yet_is_tried_again_until_the_event_expires(self):
        for i, (code, says) in enumerate(((404, b""), (200, b"n8n is starting up. Please wait"),
                                          (503, b'{"code":503,"message":"Database is not ready!"}')), 1):
            with self.subTest(code), contextlib.redirect_stderr(io.StringIO()) as said:
                self.server.posts.clear()
                self.page(self.message(i))
                self.server.code, self.server.says = code, says
                self.assertEqual(self.ev.dispatch(), "queued")
                self.assertIn("No active workflow", said.getvalue())
                self.assertNotIn(self.url, said.getvalue())
                self.assertIsNone(self.ev.dispatch())  # not before the pause is over
                self.restart()
                with patch("trigger.time.time", return_value=self.now + 20):
                    self.assertEqual(self.ev.dispatch(), "queued")
                self.server.code, self.server.says = 200, b""
                with patch("trigger.time.time", return_value=self.now + 60):
                    self.assertEqual(self.ev.dispatch(), "accepted")
                    self.assertIsNone(self.ev.dispatch())
                self.assertEqual(len(self.server.posts), 3)
                self.assertEqual(len({body["event_id"] for _, _, body in self.server.posts}), 1)
        self.server.code = 404
        self.page(self.message(4))
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.ev.dispatch(), "queued")
        with patch("trigger.time.time", return_value=self.now + 700):
            self.assertIsNone(self.ev.dispatch())
        self.assertEqual(self.ev.db.execute("SELECT status FROM event ORDER BY rowid DESC").fetchone(), ("expired",))

    def test_a_page_with_status_200_is_not_acceptance_and_is_not_sent_again(self):
        for i, says in enumerate((b"<html>Sign in</html>", b"See: n8n is starting up. Please wait"), 1):
            self.server.code, self.server.says = 200, says
            self.page(self.message(i))
            self.assertEqual(self.ev.dispatch(), "uncertain")
            with patch("trigger.time.time", return_value=self.now + 60):
                self.assertIsNone(self.ev.dispatch())
            self.assertEqual(len(self.server.posts), i)

    def test_expired_unsent_event(self):
        self.page(self.message())
        with patch("trigger.time.time", return_value=self.now + 700):
            self.assertIsNone(self.ev.dispatch())
        self.assertEqual(self.ev.db.execute("SELECT status FROM event").fetchone(), ("expired",))

    def test_change_of_destination_blocks_stale_events(self):
        self.page(self.message())
        self.write(webhook=self.url + "-other")
        self.restart()
        self.assertIsNone(self.ev.dispatch())
        self.assertEqual(self.ev.db.execute("SELECT status FROM event").fetchone(), ("held",))

    def test_later_releases_of_the_series_and_nothing_else(self):
        for version in ("0.7.30", "0.7.31", "0.7.100"):
            self.assertTrue(trigger.supported(version), version)
        for version in ("0.7.29", "0.7.3", "0.6.99", "0.8.0", "1.7.30", "0.7.31rc1", "0.7.30.1", "0.7", ""):
            self.assertFalse(trigger.supported(version), version)
        argv = ["trigger.py", "--home", str(self.home), "--check"]
        for version, code in (("0.7.31", 0), ("0.8.0", 2)):
            with patch.object(trigger, "__version__", version), patch.object(trigger.sys, "argv", argv), \
                    contextlib.redirect_stderr(io.StringIO()) as said:
                try:
                    self.assertEqual(trigger.main(), code)
                except SystemExit as stopped:
                    self.assertEqual(stopped.code, code)
            self.assertEqual("Installed is 0.8.0" in said.getvalue(), code == 2)

    def test_config_requires_explicit_tls_and_allowlist(self):
        for changes in (dict(webhook="http://example.org/test"), dict(webhook="https://example.org/test?secret=1"),
                        dict(webhook="https://a:b@example.org/test"), dict(webhook="https://example.org/test#no"),
                        dict(token="weak"), dict(token=self.token+"\n"), dict(allow=[]),
                        dict(allow=[self.sender.hash[:8]]), dict(forward_body=True)):
            self.write(**changes)
            with self.assertRaises(ValueError):
                trigger.configuration(self.file)
        self.write(webhook="https://example.org/test")
        self.assertEqual(trigger.configuration(self.file)[0].scheme, "https")


if __name__ == "__main__":
    unittest.main()
