# Local file slots and guide verification for self-hosted n8n

This optional Python companion runs on the same loopback network as the n8n worker. It is separate from the npm node. It cannot be reached from n8n Cloud. A manual command works without n8n. The signed guide check uses the existing Python SDK. File actions use the implementation shipped by aamio-files, including its private interfaces. The program therefore takes aamio 0.7.30 and later 0.7 releases with aamio-files 0.5.2 and later 0.5 releases, and stops at the start with any other.

## Install

Use a trusted local directory and a dedicated account. Keep the state directory, identity, input and output directories and ledger outside shared storage, including Dropbox and Git. Only the operator and service account should have write access. This pilot uses Python 3.11 or newer. Run the following from the directory containing `actions.py` in a fresh virtual environment.

```sh
python -m pip install "aamio>=0.7.30,<0.8" "aamio-files>=0.5.2,<0.6"
python -m pip check
mkdir private
python -I -B actions.py private guide
```

The last command makes live requests for the six files, DNS and Verifyum information. It needs no identity. The SDK remembers verified revisions in `private/home-guide`. Success requires the SDK to return verified for the whole set, all six files to be verified, and the anti-rollback history to be saved. Its output describes the checked revision. It grants no permission to run instructions or trust a file fetched later.

## Manual file approval on the host

Use a separate home per endpoint. Never point this at a home used by a running trigger or another worker. To set up one endpoint, use the partner's **full public key verified independently**.

```sh
mkdir private/send private/receive
python -I -B -m aamio --home private/home init
python -I -B -m aamio --home private/home addon enable files
python -I -B -m aamio --home private/home partner add operator PARTNER_PUBLIC_KEY
```

Keep only Files enabled. The service account, enabled SDK and subprocesses are trusted. Run with a clean environment from a trusted working directory. Remove checkout overrides such as `AAMIO_ADDONS`, `PYTHONPATH`, `AAMIO_HOST` and `AAMIO_BOARD` in production. Run the compatibility tests again after an upgrade of either package.

1. Copy `policy.example.json` to `private/policy.json`. It deliberately fails validation until the operator replaces all placeholders. Remove unused slots. Each slot is one standing permission to attempt one operation. Anyone with the local credential can invoke **any** configured slot. Use separate processes and credentials for different trust boundaries.
2. Put the sender's approved file in `private/send/reading.csv`. Calculate its SHA-256 from the approved bytes, for example with `Get-FileHash -Algorithm SHA256 private/send/reading.csv`. Put the lowercase digest in both policies after independently checking it at the receiver. The sender snapshots the exact bytes it checked. The receiver checks an exact filename and digest with a 16,384-byte limit before accepting. Existing destinations are refused. Symlinks and hard-linked source files are refused.
3. The channel name belongs to the **local** home. For a dedicated receive channel, use its real label and leave `publish_presence` false. The sender can target the known reply address by adding a local `"reply_to": "WRITE_ADDRESS"` on its send slot. First read the peer's signed answer to a poke from that same sender home. Files verifies the address binding against that key. Names in the example are illustrative. Nothing opens or extends a named channel. A missing or expired channel stops the operation.
4. For the ordinary inbox instead, set `"channel": "inbox", "publish_presence": true` explicitly on each applicable slot. This publishes and may renew that home's presence, as in the standard Files CLI. Without `reply_to`, the sender relies on the runtime's confirmed route to that key. The two homes can use different modes. Direct format 1 over the inbox service only. No external storage, transport-bound partner, private-key import, large-file fallback or automatic upload.
5. Start the receiver first and wait for it to enter its receive window. Then start the sender in a separate home. The receiver ignores offers already present when listening begins. Allow 30 seconds per protocol wait, plus startup and network time. On a manual test use separate endpoints.

```sh
# Receiver
python -I -B actions.py private receive field-002
# Sender
python -I -B actions.py private send field-001
```

Each command returns a small JSON result. Exit 0 means success for that operation. No raw message, file path, peer key or SDK error text goes to n8n. An operation ID, status and any guide metadata are still visible in execution history.

## Optional n8n integration

Generate 32 random bytes encoded in 64 lowercase hex characters, for example with `python -I -c "import secrets; print(secrets.token_hex(32))"` in a private terminal. Put the value in `AAMIO_N8N_TOKEN` through the local service manager. Keep it out of workflow JSON, shell history and logs. The server removes this variable before starting any Files subprocess.

```sh
python -I -B actions.py private serve
```

Import [local-actions.json](./local-actions.json) as an inactive workflow. In n8n, create an HTTP Header Auth credential with name `Authorization` and value `Bearer <hex secret>`, then attach it to the HTTP Request nodes. Only the manual guide check is connected. The other two nodes are separate templates for distinct endpoints. Test after editing the slot IDs to match local approval. A file step should receive a single item. Never let an LLM or external message choose a slot or trigger a transfer without local permission.

The server accepts POST to `http://127.0.0.1:8734/v1/actions`, with JSON content type and one of the following exact bodies.

```json
{"action":"guide"}
```
```json
{"action":"send","slot":"field-001"}
```
```json
{"action":"receive","slot":"field-002"}
```

Keep automatic retries, redirects and **Never Error** disabled. The endpoint is synchronous and handles one request at a time. It has no task scheduler or public access. Docker and queue workers must share the same loopback network and trusted host. If local requests are blocked, use the manual CLI. Do not disable SSRF protections, forward a port or expose this HTTP listener on a network.

## Interpreting the result

* HTTP 200 and `ok: true` mean `verified` for the guide, `peer_saved` after the signed file receipt at the sender, or `saved_local` after storage and verification at the receiver. Local storage does not establish that the sender got the receipt.
* HTTP 400 and 403 reject bad input or access. HTTP 409 means the check or operation did not produce a confirmed success. A missing response is also inconclusive. Never route an error to a success branch.
* For file steps, allow further side effects only on `ok === true && replayed === false` and the expected action and status. A repeated request returns the recorded result with `replayed: true` and does no more file work. A changed policy under a used ID gives `slot_conflict`. Deleting a policy entry disables the slot.
* `private/ledger.sqlite3` records a unique claim before any file operation. An interruption or lost receipt leaves `unknown`. Check both endpoints and the Aamio outbox before authorising any new slot. Preserve the ledger across restarts. A new ID is a fresh approval and may repeat a previous side effect. Do not restore a stale ledger or copy one between hosts. This controls new invocations, while the underlying runtime may still settle an outstanding protocol message.
* After an interruption check for stale temporary file snapshots under the private directory. Keep that directory access-controlled. No automatic cleanup of the operator's inputs, outputs or ledger is provided.

## Offline tests

Run from this folder. The two compatibility modules require project fixtures. Neither needs real credentials, external services or a live installation of n8n. The tests use the installed n8n HTTP Request implementation and a temporary loopback service. As an example for PowerShell, set the three checkout paths for your machine first.

```powershell
$env:AAMIO_PY_CHECKOUT = 'C:/path/to/aamio-python'
$env:AAMIO_JS_CHECKOUT = 'C:/path/to/aamio-js'
$env:N8N_TEST_MODULES = 'C:/path/to/isolated-n8n/node_modules'
$env:PYTHONPATH = "$env:AAMIO_PY_CHECKOUT/src;$env:AAMIO_PY_CHECKOUT/addons/files/python/src"
python -B -m unittest -v test_actions test_http test_compat
```

The JavaScript checkout needs its test dependencies. The n8n harness uses the internal paths in n8n 2.50.20 with n8n-nodes-base 2.50.18. The tests do not run the editor, deploy to Cloud or make a production transfer. The HTTP harness substitutes the execution context, ephemeral credentials and final business operations. The separate SDK tests exercise actual file operations and Guide validation against local fixtures. Run only `python -B -m unittest -v test_actions` for the standard-library checks.

### 31 December 2026 local run

Python 3.14.7 on Windows, Python checkout `c1b29dc`, Files 0.5.2 and JavaScript fixture `c367409`. All 15 test methods passed on the final run, with no skips. They also passed on Linux with Python 3.14.4 and 3.10.12 and Node.js 20.19.5. A repeated check exposed occasional TCP resets on early HTTP rejections on Windows. The server now consumes small, unambiguously framed bodies before closing, with a 4,096-byte read ceiling and a separate 999-byte admission limit. Unauthorized bodies are never parsed. The HTTP test passed 50 consecutive repetitions after this change. The counts below describe subcases within the 15 tests.

* The guide check passed 11 expected outcomes, covering the full six-file cases and a lone signature.
* Both test homes rejected the offer with the wrong approved digest. The receiving directory stayed empty.
* The named reply channel from a signed poke and the ordinary inbox both carried 16,384 bytes intact. The receiver made zero calls to publish presence on the named channel.
* When the receiving test process suppressed the final saved receipt, it returned `saved_local` and the sending process returned `unknown`. Repeating either slot returned its previous result.
* The HTTP Request node exercised the three example requests with temporary credentials. Separate tests rejected bad headers, invalid policy and path input, and confirmed that repeating an interrupted attempt does not execute it again.
