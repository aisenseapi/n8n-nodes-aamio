"""Offline policy, replay and HTTP contract tests. Python standard library only."""
from contextlib import closing
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

import actions


class Actions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.rule = dict(action="send", key="A"*43, name="report.csv", sha256="0"*64,
                         channel="inbox", publish_presence=True)
        self.write(self.rule)
        self.request = dict(action="send", slot="r1")

    def write(self, rule):
        (self.root / "policy.json").write_text(json.dumps({"r1": rule}), encoding="utf8")

    def test_explicit_inbox_consent(self):
        self.assertEqual(actions.policy(self.root)["r1"], self.rule)
        self.write({**self.rule, "channel": "files-a", "publish_presence": False, "reply_to": "a"*20})
        self.assertFalse(actions.policy(self.root)["r1"]["publish_presence"])

    def test_bad_policy(self):
        for invalid in (dict(name="../file"), dict(name="x:y"), dict(name="folder\\thing"), dict(key="Bob"),
                        dict(name="*.csv"), dict(name="COM1.txt"), dict(name="a,b"), dict(channel=""),
                        dict(name="x."), dict(sha256="a"*63), dict(key="A"*42+"B"), dict(publish_presence=False),
                        dict(channel="box"), dict(publish_presence=1), dict(action="upload"), dict(storage=True),
                        dict(reply_to="https://example.invalid"), dict(action="receive", reply_to="a"*20)):
            with self.subTest(invalid=invalid):
                self.write({**self.rule, **invalid})
                with self.assertRaises(ValueError):
                    actions.policy(self.root)

    def test_exact_network_contract(self):
        with patch.object(actions, "send_or_receive") as work:
            for bad in ({}, {"action": "guide", "url": "anything"}, {"action": "send", "slot": []},
                        {"action": "receive", "slot": "r1"}, {"action": "send", "slot": "../r1"},
                        {**self.request, "path": "other"}, {**self.request, "key": "A"*43}):
                self.assertFalse(actions.dispatch(self.root, bad)["ok"])
            work.assert_not_called()

    def test_changed_fingerprint_and_replay(self):
        with patch.object(actions, "send_or_receive", return_value="peer_saved") as work:
            self.assertTrue(actions.dispatch(self.root, self.request)["ok"])
            self.assertTrue(actions.dispatch(self.root, self.request)["replayed"])
            self.write({**self.rule, "name": "other.bin"})
            self.assertEqual(actions.dispatch(self.root, self.request)["status"], "slot_conflict")
            work.assert_called_once()

    def test_interrupted_call_never_runs_again(self):
        with patch.object(actions, "send_or_receive", side_effect=KeyboardInterrupt) as work:
            with self.assertRaises(KeyboardInterrupt):
                actions.dispatch(self.root, self.request)
            answer = actions.dispatch(self.root, self.request)
            self.assertEqual(answer["status"], "unknown")
            self.assertTrue(answer["replayed"])
            self.assertFalse(answer["ok"])
            work.assert_called_once()

    def test_transfer_timeout_redacted_and_never_retried(self):
        with patch.object(actions, "send_or_receive", side_effect=TimeoutError("private")) as work:
            for replayed in (False, True):
                answer = actions.dispatch(self.root, self.request)
                self.assertEqual(answer, {**self.request, "status": "unknown", "ok": False, "replayed": replayed})
            work.assert_called_once()

    def test_source_size_digest_links(self):
        path = self.root / "input.txt"
        for size in (1, 16384, 16385):
            data = b"a"*size
            path.write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            if size <= actions.LIMIT:
                self.assertEqual(actions.checked_file(path, digest), data)
            else:
                with self.assertRaises(ValueError):
                    actions.checked_file(path, digest)
            with self.assertRaises(ValueError):
                actions.checked_file(path, "0"*64)
        path.write_bytes(b"a")
        os.link(path, self.root / "other")
        with self.assertRaises(ValueError):
            actions.checked_file(path, hashlib.sha256(b"a").hexdigest())

    def test_reject_weak_or_absent_header_secret(self):
        for token in ("", "abc", "x"*64, "a"*63):
            with self.assertRaises(ValueError):
                actions.server(self.root, token, 0)

    def test_http_authentication_and_status(self):
        token = secrets.token_hex(32)
        listener = actions.server(self.root, token, 0)
        thread = Thread(target=listener.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(listener.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(listener.shutdown)

        def post(body, path="/v1/actions", **changes):
            headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token, **changes}
            with closing(HTTPConnection("127.0.0.1", listener.server_port, timeout=5)) as client:
                client.request("POST", path, body, headers)
                resp = client.getresponse()
                return resp.status, json.loads(resp.read())

        body = json.dumps(self.request)
        with patch.object(actions, "send_or_receive", return_value="peer_saved") as work:
            for headers in ({"Origin": "https://example.invalid"}, {"Authorization": "no"}, {"Host": "other"}):
                self.assertEqual(post(body, **headers)[0], 403)
            self.assertEqual(post(body, path="/v1/actions?token=1")[0], 403)
            self.assertEqual(post(body, **{"Content-Type": "text/plain"})[0], 400)
            self.assertEqual(post('{"slot":"a","slot":"b"}')[0], 400)
            self.assertEqual(post("x"*1000)[0], 400)
            self.assertEqual(post(body.ljust(1000))[0], 400)
            self.assertEqual(post(body.ljust(4096), Authorization="wrong")[0], 403)
            self.assertEqual(post("[]")[0], 400)
            self.assertEqual(post('{"action":"send","slot":"r2"}')[0], 409)
            work.assert_not_called()
            self.assertEqual(post(body), (200, {**self.request, "ok": True, "status": "peer_saved", "replayed": False}))
            self.assertTrue(post(body)[1]["replayed"])
            work.assert_called_once()
        with patch.object(actions, "guide_result", return_value=("expired", {})):
            self.assertEqual(post('{"action":"guide"}')[0], 409)

    def test_workflow_template(self):
        template = json.loads(Path(__file__).with_name("local-actions.json").read_text(encoding="utf8"))
        self.assertIs(template["active"], False)
        for node in template["nodes"]:
            self.assertNotIn("credentials", node)
            if node["type"] == "n8n-nodes-base.httpRequest":
                p = node["parameters"]
                self.assertEqual(p["genericAuthType"], "httpHeaderAuth")
                self.assertEqual(p["url"], "http://127.0.0.1:8734/v1/actions")
                self.assertEqual(p["method"], "POST")
                self.assertFalse(node.get("retryOnFail"))
                self.assertIn(json.loads(p["jsonBody"])["action"], ("send", "receive", "guide"))
                self.assertFalse(p["options"]["redirect"]["redirect"]["followRedirects"])


if __name__ == "__main__":
    unittest.main()
