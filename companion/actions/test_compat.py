"""Offline compatibility against the project's Guide vectors and inbox simulator."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import actions

NODE = """
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const root = process.argv[1];
const { FakeAamio } = await import(pathToFileURL(resolve(root, 'test/fake-aamio.mjs')));
const { serveFake } = await import(pathToFileURL(resolve(root, 'test/serve-fake.mjs')));
// The SDK uses /watch for pokes. Route it through the simulator's /find implementation.
class FileBoard extends FakeAamio {
  async boardAnswer(url, init) {
    if (url.pathname !== "/watch" || init.method !== "POST") return super.boardAnswer(url, init);
    const query = JSON.parse(init.body);
    const places = [];
    for (const filter of query.places) {
      const body = JSON.stringify({...filter, after:query.after || 0});
      const page = await super.boardAnswer(new URL("/find", url), {...init, body});
      places.push(await page.json());
    }
    return this.reply(200, {places, next:this.boardSeq, more:false});
  }
}
const fake = new FileBoard({now: Math.floor(Date.now()/1000)});
const { env } = await serveFake({after: () => {}}, fake);
console.log(JSON.stringify({AAMIO_HOST: env.AAMIO_HOST, AAMIO_BOARD: env.AAMIO_BOARD}));
"""


class Offline(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def test_six_file_guide_vectors(self):
        from aamio import guide, dnstxt
        src = Path(os.environ["AAMIO_PY_CHECKOUT"]) / "testdata" / "guide_vectors.json"
        v = json.loads(src.read_text(encoding="utf8"))
        cases = [x for x in v["cases"] if x.get("all") or x["name"] == "signatures: one signature"]
        self.assertGreaterEqual(len(cases), 11)
        for i, case in enumerate(cases):
            with self.subTest(name=case["name"]):
                files = {**v["files"], **case.get("files", {})}
                def fetch(url, most):
                    if files[url] is None:
                        raise ValueError("404")
                    return files[url].encode()
                def records(name):
                    return [s.encode() for s in v["dns"][name]]
                root = self.root / str(i)
                root.mkdir()
                with patch.multiple(guide, KEYS=v["keys"], NEWEST=tuple(v["newest"]), fetch=fetch,
                                    AGAIN_SECONDS=0, clock=lambda: v["clock"]), patch.object(dnstxt, "txt", records):
                    answer = actions.dispatch(root, {"action": "guide"})
                self.assertEqual(answer["status"], case["status"])
                if answer["ok"]:
                    self.assertEqual(answer["files_verified"], 6)
                    self.assertEqual(answer["signatures_valid"], 2)
                    self.assertNotIn(str(root), str(answer))

    def test_two_homes_pinned_channel_refusal_and_lost_receipt(self):
        from aamio_files import transfer
        from aamio.runtime import Runtime
        js = os.environ["AAMIO_JS_CHECKOUT"]
        peer = subprocess.Popen(["node", "--input-type=module", "-e", NODE, js],
                                stdout=subprocess.PIPE, text=True)
        self.addCleanup(peer.stdout.close)
        self.addCleanup(peer.wait, timeout=5)
        self.addCleanup(peer.terminate)
        endpoints = json.loads(peer.stdout.readline())
        self.assertEqual(set(endpoints), {"AAMIO_HOST", "AAMIO_BOARD"})
        for host in endpoints.values():
            self.assertRegex(host, r"^http://127\.0\.0\.1:[0-9]+$")
        self.enter_environment(endpoints)
        sender, receiver = (self.root / d for d in ("alice", "bob"))
        for root in (sender, receiver):
            (root / "send").mkdir(parents=True)
            (root / "receive").mkdir()
        def command(root, *args):
            out = subprocess.run([sys.executable, "-B", "-m", "aamio", "--home", str(root / "home"), *args],
                                 check=True, capture_output=True, timeout=45)
            return json.loads(out.stdout)
        a, b = command(sender, "init"), command(receiver, "init")
        command(sender, "partner", "add", "bob", b["key"])
        command(receiver, "partner", "add", "alice", a["key"])
        post = command(sender, "poke", "send", "--to", "bob", "--text", "File fixture")["post"]["id"]
        command(receiver, "poke", "list")
        address = command(receiver, "poke", "answer", post, "--text", "Ready")["reply_to"]
        messages = command(sender, "read")["messages"]
        self.assertTrue(any(m.get("verified") and m["from_key"] == b["key"] and
                            m["body"].get("reply_to") == address for m in messages))
        label = next(c["label"] for c in command(receiver, "channel", "list")["channels"] if c["w"] == address)
        self.assertNotEqual(label, "inbox")
        content = bytes(range(256)) * 64
        sha = hashlib.sha256(content).hexdigest()
        for slot in ("refused", "named", "allowed", "no-receipt"):
            with self.subTest(slot=slot):
                allowed = slot != "refused"
                file = slot + ".bin"
                (sender / "send" / file).write_bytes(content)
                for root, direction, key, digest in (
                    (sender, "send", b["key"], sha),
                    (receiver, "receive", a["key"], sha if allowed else "0"*64),
                ):
                    policy = {slot: dict(action=direction, name=file, key=key, sha256=digest,
                                         channel="inbox", publish_presence=True)}
                    if slot == "named" and direction == "send":
                        policy[slot].update(reply_to=address)
                    if slot == "named" and direction == "receive":
                        policy[slot].update(channel=label, publish_presence=False)
                    (root / "policy.json").write_text(json.dumps(policy), encoding="utf8")
                start = transfer.Link.start_fresh
                children = []
                def ready(link):
                    # Real start watermark before the first offer, without sleeps.
                    start(link)
                    children.append(subprocess.Popen(
                        [sys.executable, "-B", actions.__file__, str(sender), "send", slot],
                        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE))
                body = {"action": "receive", "slot": slot}
                real_send = transfer.Link.send
                def send_unless_lost(link, frame):
                    if slot == "no-receipt" and frame["kind"] == "saved":
                        return
                    return real_send(link, frame)
                with patch.object(transfer.Link, "start_fresh", ready), patch.object(actions, "TIMEOUT", 20), \
                        patch.object(transfer.Link, "send", send_unless_lost):
                    if slot == "named":
                        with patch.object(Runtime, "publish_presence", side_effect=AssertionError) as publish:
                            got = actions.dispatch(receiver, body)
                            publish.assert_not_called()
                    else:
                        got = actions.dispatch(receiver, body)
                self.assertEqual(len(children), 1, got)
                child, = children
                sent = json.loads(child.communicate(timeout=75)[0])
                self.assertEqual(child.returncode, 0 if slot in ("allowed", "named") else 1)
                self.assertEqual(sent["status"], {"allowed": "peer_saved", "named": "peer_saved", "refused": "declined",
                                                 "no-receipt": "unknown"}[slot])
                self.assertEqual(got["status"], "saved_local" if allowed else "declined")
                path = receiver / "receive" / file
                self.assertEqual(path.exists(), allowed)
                if allowed:
                    self.assertEqual(path.read_bytes(), content)
                self.assertEqual(actions.dispatch(receiver, body), {**got, "replayed": True})
                self.assertEqual(actions.dispatch(sender, {"action": "send", "slot": slot}),
                                 {**sent, "replayed": True})

    def enter_environment(self, endpoints):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("AAMIO_")}
        env.update(endpoints, AAMIO_ADDONS="aamio_files", AAMIO_VERIFYUM="http://127.0.0.1:9",
                   AAMIO_HOME=str(self.root / "unset"), NO_PROXY="127.0.0.1,localhost")
        replace = patch.dict(os.environ, env, clear=True)
        replace.start()
        self.addCleanup(replace.stop)


if __name__ == "__main__":
    unittest.main()
