# Local listener for aamio Trigger

The **aamio Trigger** node receives a small webhook. This separate Python process holds your aamio identity on a machine you control. It can watch sealed messages, contact invitations (pokes), or both. Use one dedicated home and one dedicated token per workflow. The process does not read workflow input or run commands. It never sends an answer, a receipt, a pairing request or an approval.

## First run

1. Use a private directory outside the repository, outside cloud sync and outside any existing aamio home. Create and activate an isolated Python environment in a separate directory. Install the SDK with `python -m pip install -r requirements.txt` from this folder. The listener takes aamio 0.7.30 and later 0.7 releases, and checks the version at startup.
2. Create an identity with `aamio --home PRIVATE_DIR init --archive off` when setting up message reception. This normal SDK setup opens an inbox and publishes presence. Register the partner with `aamio --home PRIVATE_DIR partner add NAME FULL_PUBLIC_KEY`. Adding a contact can rotate the inbox and publish presence. Share the **current** public contact information privately. For a poke-only listener with no presence, use an existing dedicated home with a key and skip both commands. The listener needs no CLI address book entry for a poke.
3. In n8n, add **aamio Trigger**. Create its credential with a new high-entropy secret. Use a password manager or generate locally with `python -c "import secrets; print(secrets.token_urlsafe(32))"` in a private shell. Set the same secret on the local listener. Never enter this token as an expression or in a workflow field. It grants permission to inject events, including the verified flag.
4. Put the following JSON in `PRIVATE_DIR/n8n-trigger.json`. Replace all three placeholders. Keep the file private to the service account (mode 600 on Unix, restricted ACL on Windows). The allow list takes 1 to 128 **full**, canonical base64url signing keys. A short display prefix cannot authorize a sender. The credential takes 32 to 128 base64url characters. Use the exact production webhook URL shown by n8n. HTTPS is required except for numeric HTTP loopback addresses in local tests. Query parameters, fragments and credentials in URLs are rejected. The listener does not follow redirects.

```json
{
  "webhook": "https://YOUR-INSTANCE/webhook/YOUR-ID/aamio-events",
  "token": "REPLACE_WITH_FRESH_SECRET",
  "allow": ["REPLACE_WITH_FULL_PARTNER_PUBLIC_KEY"]
}
```

5. Activate a workflow without side effects. For example, inspect the event metadata in a manual test workflow. Use a disposable identity and separate home when testing the temporary n8n test URL. Events already recorded under that home will not be re-sent just because the URL changes. Before real use, verify the production URL with a fresh intentional event.
6. Run `python trigger.py --home PRIVATE_DIR --check`. This checks the local setup and configuration shape without a network request. It cannot check an inbox, server, TLS certificate or n8n credential. Choose **one** command below and leave it running.

```sh
python trigger.py --home PRIVATE_DIR --source poke --run
python trigger.py --home PRIVATE_DIR --source message --run
python trigger.py --home PRIVATE_DIR --source both --renew-and-publish --run
```

Stop with Ctrl+C. Allow in-progress SDK network waits to finish. Close the listener before using the normal CLI against its home. Run a single instance on a local filesystem with working locking. The SDK takes an exclusive home lock. Never reuse the home of a bot, service or interactive session. The webhook credential, URL and allow list load on startup. Restart after editing them. Changing the URL, identity, allow list or source holds prior unsent events for review. Rotating only the webhook token preserves the queue.

## What gets delivered

- `message` (default) watches the existing primary inbox and its unexpired, unmuted prior generations over HTTPS long polling. It does not watch arbitrary channels, board reply inboxes or local transports. The SDK checks the sender signature, destination and body hash locally. The listener checks those again, requires the explicitly approved full sender key and opens the sealed envelope before emitting an event. Plaintext is skipped, even if signed. The listener sends no message text and leaves the ordinary CLI read cursor alone. A sealed envelope can contain control data as well as text. An event is never authorization.
- `poke` uses the SDK's server-sent event reader with a waiting JSON fallback on the board. It watches the open board and the home's readable scopes and doors, up to the SDK limit of eight places including the open board. Ordinary places require the target poke tag. A door may receive a need without that tag. The listener requires an unexpired SDK record, an allowed full key and a reply address. The board checks signatures on creation and omits proof in the feed. Every poke event therefore has **verified=false**. It represents a board observation. No answer or pairing follows. Use a dedicated home that has only ever used the official board. Cached posts are trusted as local SDK state. A poke-only listener never opens an inbox, renews it or publishes presence.
- `both` starts both sources. If a source exits, the companion stops and returns 2. Investigate source availability before restarting it. Without `--renew-and-publish`, an expired or missing primary inbox requires intervention. That option explicitly opts in to SDK inbox rotation and presence publication, including the write address and configured tags. It is refused in poke-only mode. Existing presence from setup may still be live without this option.
- On first use, eligible items already in the active inbox or SDK's live poke cache are included. Keep a fresh home when a historical event would be unexpected. The listener pins the SDK default aamio service and board, watches SDK inboxes with thread instance IDs, and refuses a different board setting.

### Wire contract

One JSON object per POST. Headers are `Content-Type: application/json` and `X-Aamio-Token` containing the shared secret. An illustrative payload follows.

```json
{
  "version": 1,
  "kind": "message",
  "event_id": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "sender_prefix": "01234567",
  "verified": true
}
```

The only other accepted pair is `kind=poke` with `verified=false`. The trigger trusts the local listener's assertions over an authenticated connection. It cannot independently verify signatures from this payload. Protect reverse-proxy, request and execution logs. A shared token is a bearer credential. A holder can forge events. The eight hexadecimal characters are a public key hash prefix for display only. The prefix and event ID can link events. Do not use either to infer a person's identity.

The ID is the lower-case SHA-256 hex digest of compact UTF-8 JSON `[1,kind,recipient_public_key,sender_public_key,reference]`. The reference is the SHA-256 of the sealed body for an inbox message or the board post ID for a poke. Repeated copies of that envelope count as one event for the same sender and recipient. Fresh encryption of the same text produces a new event. Duplicate prevention across different n8n runs or instances is a workflow responsibility. Persist a unique event ID in your own durable store before an irreversible step, and require separate explicit authorization. A duplicate HTTP request can still start a workflow. Never wire these events directly to actions requiring approval.

## Operations and recovery

```sh
python trigger.py --home PRIVATE_DIR --status
python trigger.py --home PRIVATE_DIR --lookup EVENT_ID
```

Status shows counts. Lookup returns the local reference, kind and outcome. To inspect the original, first stop the listener and keep all output private. While the original still exists, use `aamio --home PRIVATE_DIR --no-archive read` and match the returned `sha256` for a message. This ordinary CLI command can publish presence and advance its own cursor. For a poke use `aamio --home PRIVATE_DIR poke show POST_ID`. Expired events can no longer be retrieved from the service. A reference is never a copy of the original.

The local SQLite database `n8n-trigger.sqlite` contains cursors, hashes, post IDs, key prefixes, deadlines and delivery state. It contains no message, full public key, token or webhook URL. The separate SDK home contains secrets, contacts, scopes and the SDK's normal poke cache, including titles, text and addresses. Private file permissions and backups matter. Rows have no automatic purge in this pilot. Review disk use and agree retention before long-running deployment. Removing the database loses deduplication and may replay live events.

- The inbox cursor and pending events commit together. A changed thread instance resets the listener's independent cursor. The SDK saves pokes and its board cursor atomically. Startup rescans live records to cover interruption before the callback.
- The dispatcher records `sending` before the HTTP request. An ordinary pre-request connection failure gets bounded backoff, up to 60 seconds between attempts, until the event expires. So do the answers n8n gives when no workflow can have started. They are HTTP 404 while the workflow is off or n8n has just restarted, a start-up page while n8n upgrades its database, and `Database is not ready!`. No delivery guarantee survives expiry, loss of the home, inaccessible services or stopped workers.
- HTTP 200, 202 or 204 with an empty body means `accepted` by the endpoint. It says nothing about workflow completion, business approval or the person reading a message. Other selected 4xx errors become `refused`. A redirect, a page with status 200, any other 5xx, a lost response, or a crash after claiming becomes `uncertain`. None of those automatically resends. Check n8n executions by event ID. Keep workflow actions idempotent and request a new event only after reconciling the previous outcome.
- The sender makes one POST at a time. Unknown outcomes sacrifice automatic delivery to avoid an unsafe duplicate. Monitor exit code, stderr, status counts and n8n executions. SDK reconnects do not prove that a watch is healthy. Test source-to-workflow reception separately.

## Reproduce offline checks

Run `python -B -m unittest -v test_trigger` here after the installation above, and again after an upgrade of aamio. Tests use ephemeral SDK identity homes, real signing and encryption, synthetic service pages and SSE streams, and a real loopback HTTP receiver. No production endpoint, Cloud account, partner data or workflow activation is required. Check a real n8n test URL, a fresh inbox, a public poke, credential rotation, denied senders, loss of connection, TLS proxy behavior and event deduplication under load before rollout.

After building the npm package with its development dependencies installed, run `node contract.mjs PATH_TO_BUILT_PROJECT` here. The argument is the folder containing `dist` and `node_modules`. Use Node.js 22.16 or newer and ensure `python` on PATH runs the test environment. This separate harness starts a loopback server and one fixed Python test with disposable data. It checks that the actual compiled webhook method admits a message and a poke without granting approval, then rejects an invalid credential, an inconsistent proof flag and a forged approval. It simulates n8n's host functions. The listener itself never launches commands.

To exercise the actual self-hosted runtime, use an existing local npm installation of n8n 2.50.20 and its compatible Node.js runtime. Run the following from this folder, substituting the installed CLI script and candidate project paths.

```sh
python -B local_n8n.py /path/to/node_modules/n8n/bin/n8n /path/to/built/project
```

The test starts its own n8n process on numeric loopback and a random port. It copies the compiled package into a temporary user directory, disables diagnostics and the remote catalog, blocks outbound Node TCP connections and directs proxy requests to a closed loopback endpoint. It creates one temporary local owner and credential, activates an isolated workflow with the trigger and a No Operation node, waits for actual webhook registration, and posts the synthetic SDK fixtures and rejection cases. The harness terminates its own process and discards the temporary home. Run it on a trusted single-user machine. No n8n Cloud login is used.

On 31 December 2026, the 23 unit and integration tests passed with aamio 0.7.30 on Windows with Python 3.14.7 and on Linux with Python 3.14.4 and 3.10.12. Both contract checks passed on Windows with Node.js 24.22.2. The real isolated n8n 2.50.20 returned HTTP 200 for the message and the board observation, 403 for the bad token and 400 for each malformed claim. Exactly two successful workflow executions were stored, with the expected event IDs and distinct evidence. The execution payloads contained none of the tested secret, address, key or body values. In a separate trial a message arrived while n8n restarted. The listener kept it, and the workflow started once when n8n was ready. This test covers synthetic upstream service input and a real local n8n process. Verify Cloud compatibility and an actual authorized source separately.
