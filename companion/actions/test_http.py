"""Real n8n HTTP Request to the real localhost endpoint. No network beyond loopback."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

import actions


class Request(unittest.TestCase):
    def test_n8n_http_node(self):
        self.assertTrue(Path(os.environ["N8N_TEST_MODULES"]).is_absolute())
        token = secrets.token_hex(32)
        env = {k: v for k, v in os.environ.items()
               if k.lower() not in ("http_proxy", "all_proxy", "https_proxy") and not k.startswith("AAMIO_")}
        env.update(TEST_LOCAL_BEARER=token, NO_PROXY="127.0.0.1,localhost")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            policy = {slot: dict(action=action, key="A"*43, name="report.csv", sha256="0"*64,
                                 channel="inbox", publish_presence=True)
                      for slot, action in (("field-001", "send"), ("field-002", "receive"))}
            (root / "policy.json").write_text(json.dumps(policy), encoding="utf8")
            with actions.server(root, token, 0) as listener, \
                    patch.object(actions, "guide_result", return_value=("verified", {})), \
                    patch.object(actions, "send_or_receive", side_effect=["peer_saved", "saved_local"]):
                thread = Thread(target=listener.serve_forever, daemon=True)
                thread.start()
                try:
                    child = subprocess.run(["node", str(Path(__file__).with_name("test_http.cjs")),
                                            str(listener.server_port)], capture_output=True, encoding="utf8",
                                           timeout=90, env=env)
                finally:
                    listener.shutdown()
                    thread.join()
                self.assertEqual(child.returncode, 0, child.stderr.replace(token, "[redacted]"))
                self.assertEqual(child.stdout.strip().splitlines(), ["verified", "peer_saved", "saved_local"])


if __name__ == "__main__":
    unittest.main()
