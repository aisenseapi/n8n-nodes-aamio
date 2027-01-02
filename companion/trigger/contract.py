"""The listener of aamio-automation against the trigger. Started by contract.mjs, and takes a loopback address only.

AAMIO_AUTOMATION_TESTS is programs/automation/tests in a checkout of aamio-python, of the version that is installed."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.environ["AAMIO_AUTOMATION_TESTS"])
import test_listener
from aamio_automation import listener


class Contract(test_listener.Listener):
    details = None

    def runTest(self):
        details = self.details or json.load(sys.stdin)
        self.assertRegex(details["webhook"], r"\Ahttp://127\.0\.0\.1:[0-9]+/webhook/[A-Za-z0-9_-]+/aamio-events\Z")
        self.write(webhook=details["webhook"], token=details["token"])
        self.restart()
        msg = self.message()
        self.page(msg)
        self.stream([(self.invitation(), [0])], self.ev.poke)
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertEqual(self.ev.dispatch(), "accepted")
        self.assertIsNone(self.ev.dispatch())
        self.event_ids = [row[0] for row in self.ev.db.execute("SELECT id FROM event ORDER BY rowid")]
        self.sensitive = [self.sender.public, self.rt.keys.public, self.channel.w, self.channel.read_key,
                          msg["body"], "private body", details["token"]]
        event = dict(version=1, kind="message", sender_prefix="0"*8, event_id="f"*64, verified=True)
        self.assertEqual(listener.post(self.ev.parts, self.token, event), "refused")
        for changes in (dict(kind="poke"), dict(approved=True)):
            self.assertEqual(listener.post(self.ev.parts, self.ev.token, dict(event, **changes)), "refused")


if __name__ == "__main__":
    result = unittest.TextTestRunner().run(unittest.TestSuite([Contract()]))
    sys.exit(0 if result.wasSuccessful() else 1)
