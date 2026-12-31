"""Offline n8n 2.50.20 smoke test. No existing n8n home or external API is used."""
from contextlib import closing
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from contract import Contract


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main(cli, candidate, home):
    if json.loads((cli.parent.parent / "package.json").read_text())["version"] != "2.50.20":
        raise RuntimeError("expected local n8n 2.50.20")
    package = home / ".n8n" / "nodes" / "node_modules" / "n8n-nodes-aamio"
    package.mkdir(parents=True)
    shutil.copyfile(candidate / "package.json", package / "package.json")
    shutil.copytree(candidate / "dist", package / "dist")
    (package.parent.parent / "package.json").write_text(json.dumps({
        "name": "installed-nodes", "private": True,
        "dependencies": {"n8n-nodes-aamio": json.loads((package / "package.json").read_text())["version"]}}))
    guard = home / "loopback.cjs"
    guard.write_text("""
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = net._normalizeArgs(args)[0];
  if (options.port && !['127.0.0.1', 'localhost', '::1'].includes(options.host || 'localhost')) {
    throw new Error('Offline test: non-loopback network blocked');
  }
  return connect.apply(this, args);
};
""", encoding="utf-8")
    main_port = port()
    broker = port()
    while broker == main_port:
        broker = port()
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROCESSOR_ARCHITECTURE", "LANG"}}
    env.update(dict(N8N_USER_FOLDER=str(home), HOME=str(home), USERPROFILE=str(home),
                    APPDATA=str(home), LOCALAPPDATA=str(home), TMP=str(home), TEMP=str(home), TMPDIR=str(home),
                    N8N_PORT=str(main_port), N8N_LISTEN_ADDRESS="127.0.0.1", N8N_HOST="127.0.0.1",
                    N8N_PROTOCOL="http", N8N_SECURE_COOKIE="false", N8N_RUNNERS_MODE="external",
                    N8N_RUNNERS_BROKER_PORT=str(broker), N8N_RUNNERS_BROKER_LISTEN_ADDRESS="127.0.0.1",
                    N8N_RUNNERS_AUTH_TOKEN=secrets.token_urlsafe(32), N8N_DIAGNOSTICS_ENABLED="false",
                    N8N_VERSION_NOTIFICATIONS_ENABLED="false", N8N_TEMPLATES_ENABLED="false",
                    N8N_PERSONALIZATION_ENABLED="false", N8N_HIRING_BANNER_ENABLED="false",
                    N8N_ENCRYPTION_KEY=secrets.token_urlsafe(32), N8N_LOG_LEVEL="warn",
                    N8N_COMMUNITY_PACKAGES_ENABLED="true", N8N_LICENSE_AUTO_RENEW_ENABLED="false",
                    N8N_VERIFIED_PACKAGES_ENABLED="false", N8N_DISABLED_MODULES="mcp-registry",
                    NODE_PATH=str(cli.parent.parent.parent), NODE_OPTIONS=f'--require="{guard.as_posix()}"',
                    HTTPS_PROXY="http://127.0.0.1:1", HTTP_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1"))
    cookie = ""

    def call(path, data=None, expected=(200, 201)):
        nonlocal cookie
        connection = http.client.HTTPConnection("127.0.0.1", main_port, timeout=15)
        try:
            request_headers = {"Cookie": cookie, "Content-Type": "application/json"}
            connection.request("POST" if data is not None else "GET", path,
                               json.dumps(data).encode() if data is not None else None, request_headers)
            with connection.getresponse() as response:
                text = response.read()
                if response.status not in expected:
                    raise RuntimeError(f"{path.split('/')[1]} returned {response.status}, expected {expected}")
                if response.getheader("Set-Cookie"):
                    cookie = response.getheader("Set-Cookie").split(";")[0]
                if not text:
                    return None
                result = json.loads(text)
                return result.get("data") if isinstance(result, dict) else result
        finally:
            connection.close()

    with (home / "trial.log").open("wb") as output:
        service = subprocess.Popen([shutil.which("node"), cli, "start"], env=env, cwd=home,
                                   stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT)
        try:
            for _ in range(240):
                if service.poll() is not None:
                    raise RuntimeError("trial server exited during startup")
                try:
                    call("/healthz/readiness")
                    break
                except (OSError, RuntimeError):
                    time.sleep(0.5)
            else:
                raise TimeoutError("trial n8n startup")
            print("n8n 2.50.20 ready on loopback", flush=True)
            call("/rest/owner/setup", dict(email="demo@example.invalid", firstName="Demo", lastName="Local",
                                           password="aA2!" + secrets.token_hex(12)))
            types = [d["name"] for d in call("/types/nodes.json") if "aamio" in d["name"]]
            if "n8n-nodes-aamio.aamioTrigger" not in types:
                raise RuntimeError("compiled node not found")
            print("Types", types, flush=True)
            token = secrets.token_urlsafe(32)
            credential = call("/rest/credentials", dict(name="Temporary event", type="aamioTriggerApi",
                                                         data=dict(token=token)))
            webhook = str(uuid4())
            start = dict(id=str(uuid4()), name="Event", type="n8n-nodes-aamio.aamioTrigger", typeVersion=1,
                         parameters={}, position=[0, 0], webhookId=webhook,
                         credentials=dict(aamioTriggerApi=dict(id=credential["id"], name=credential["name"])))
            end = dict(id=str(uuid4()), name="Inspect", type="n8n-nodes-base.noOp", typeVersion=1,
                       parameters={}, position=[200, 0])
            workflow = call("/rest/workflows", dict(name="Isolated trigger", active=False, nodes=[start, end],
                            connections=dict(Event=dict(main=[[dict(node="Inspect", type="main", index=0)]])),
                            settings=dict(executionOrder="v1", saveDataSuccessExecution="all")))
            active = call("/rest/workflows/" + workflow["id"] + "/activate", dict(versionId=workflow["versionId"]))
            print("Isolated workflow active", active.get("active"), flush=True)
            database = home / ".n8n" / "database.sqlite"
            with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
                for _ in range(20):
                    registered = db.execute("SELECT webhookPath FROM webhook_entity WHERE workflowId=?",
                                            (workflow["id"],)).fetchall()
                    if registered:
                        break
                    time.sleep(0.25)
            if len(registered) != 1 or not registered[0][0].endswith("/aamio-events"):
                raise RuntimeError(f"expected one local registered webhook, found {len(registered)}")
            path = "/webhook/" + registered[0][0]
            trial = Contract()
            trial.details = dict(webhook=f"http://127.0.0.1:{main_port}{path}", token=token)
            statuses = []
            original = http.client.HTTPConnection.getresponse

            def record_status(connection):
                response = original(connection)
                statuses.append(response.status)
                return response

            with patch.object(http.client.HTTPConnection, "getresponse", record_status):
                run = unittest.TextTestRunner(stream=io.StringIO()).run(unittest.TestSuite([trial]))
            print("Webhook response codes", statuses, flush=True)
            if not run.wasSuccessful() or statuses != [200, 200, 403, 400, 400]:
                raise RuntimeError("unexpected local webhook result")
            with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
                for _ in range(60):
                    executions = db.execute("""SELECT status,data FROM execution_entity e
                                             JOIN execution_data d ON e.id=d.executionId
                                             WHERE workflowId=?""", (workflow["id"],)).fetchall()
                    if len(executions) >= 2 and all(row[0] == "success" for row in executions):
                        break
                    time.sleep(0.25)
                if len(executions) != 2 or sorted(row[0] for row in executions) != ["success", "success"]:
                    raise RuntimeError("expected exactly 2 successful workflow executions")
                joined = "".join(str(row[1]) for row in executions)
                if any(secret in joined for secret in trial.sensitive) or not all(item in joined for item in (
                        "listener_checked_signature", "board_attested", *trial.event_ids)):
                    raise RuntimeError("unexpected workflow execution data")
            print("Self-hosted n8n OK. Two successful executions. Checked private fixture fields absent.")
        finally:
            if service.poll() is None:
                service.terminate()
                try:
                    service.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    service.kill()
                    service.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="aamio-n8n-check-") as directory:
        main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), Path(directory).resolve())
