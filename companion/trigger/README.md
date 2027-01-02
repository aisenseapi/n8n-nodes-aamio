# The listener for aamio Trigger

The **aamio Trigger** node starts a workflow when somebody you have named sends a sealed message, or a poke on the board. A listener on a machine of your own tells n8n about it. The listener is part of [aamio-automation](https://pypi.org/project/aamio-automation/), for Python 3.11 or newer.

It sends on the kind, an id and the first characters of the sender's key hash. It never sends what a message says, and never answers, approves or pairs anything.

## First run

1. Install it in an environment of its own, and give the listener an aamio home that nothing else uses. Keep the home on a local disk, outside Git and outside a folder that is synced.

   ```sh
   python -m pip install aamio-automation
   aamio --home listener init --archive off
   aamio --home listener whoami
   ```

   `init` opens an inbox and publishes its address. A listener for pokes alone needs neither: leave that line out.
2. Others reach the listener by the `key` that `whoami` shows. Give it to the senders, and get their full public keys, in a way you trust.
3. In n8n, add **aamio Trigger** and create its credential with a new secret. `python -c "import secrets; print(secrets.token_urlsafe(32))"` makes one. Anyone who has it can start the workflow, so never put it in a workflow field or an expression.
4. Put this in `listener/listener.json`, private to the account the listener runs as:

   ```json
   {
     "webhook": "https://YOUR-INSTANCE/webhook/YOUR-ID/aamio-events",
     "token": "THE_SECRET_FROM_THE_CREDENTIAL",
     "allow": ["THE_FULL_PUBLIC_KEY_OF_A_SENDER"]
   }
   ```

   `webhook` is the production URL that the trigger shows. It must be HTTPS unless n8n is on the same machine. `allow` holds 1 to 128 keys. Everybody else is passed over in silence.
5. Activate a workflow without side effects. Then check the settings, start the listener and leave it running:

   ```sh
   aamio-automation listen listener --check
   aamio-automation listen listener --source both --renew-and-publish
   ```

Without `--source` it watches messages. `poke` watches pokes alone. An inbox lives for an hour at most, and `--renew-and-publish` opens a new one in time and publishes its address. Without it, the listener stops when the inbox has expired.

To try the test URL in n8n, use a listener home you can throw away. An event that has been handed over once is not sent again when the address changes.

[The listener's own page](https://github.com/aisenseapi/aamio-python/blob/main/programs/automation/docs/listener.md) has the rest: what happened to an event, how to look one up, and what the record holds.

## What the trigger takes

One JSON object in each POST, with `Content-Type: application/json` and the secret in `X-Aamio-Token`:

```json
{
  "version": 1,
  "kind": "message",
  "event_id": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "sender_prefix": "01234567",
  "verified": true
}
```

The only other pair is `"kind": "poke"` with `"verified": false`. The listener has checked the signature of a message. For a poke the board has, and does not pass the proof on. The trigger itself checks the shared secret and the form of the event, and not the sender again.

- HTTP 200 means that n8n took the event. It does not mean that the workflow ended well, or that anybody has approved anything.
- The same event can come twice. Keep `event_id` in a store of your own before a step that cannot be undone.
- `sender_prefix` is for display. Never let it decide anything.
- n8n answers 404 while the workflow is off, and a start-up page while it starts. The listener then tries again until the event expires. When an answer is lost it does not, because the workflow may have started.

## If you used trigger.py

Stop it, and give `aamio-automation listen` the same home. It reads `n8n-trigger.json` as it is and goes on with the same record, so nothing is told twice.

| Before | Now |
| --- | --- |
| `python trigger.py --home HOME --check` | `aamio-automation listen HOME --check` |
| `python trigger.py --home HOME --source poke --run` | `aamio-automation listen HOME --source poke` |
| `python trigger.py --home HOME --status` | `aamio-automation listen HOME --status` |

`trigger.py` is still in [the source of version 0.2.0](https://github.com/aisenseapi/n8n-nodes-aamio/tree/v0.2.0/companion/trigger).

## Test the trigger with the listener

Both tests need `aamio-automation` in the Python that `python` starts, and its tests from [aamio-python](https://github.com/aisenseapi/aamio-python), in the version that is installed. `AAMIO_AUTOMATION_TESTS` is the path of `programs/automation/tests` there. The package is this repository after `npm run build`, with its dependencies installed. They run on this machine alone, with keys made for the occasion.

```sh
node contract.mjs PATH_TO_BUILT_PACKAGE
python -B local_n8n.py PATH_TO/node_modules/n8n/bin/n8n PATH_TO_BUILT_PACKAGE
```

The first runs the built trigger with stand-ins for n8n's own functions. It takes a message and a poke, and turns away a wrong secret, a wrong proof flag and a forged approval. The second starts a real n8n 2.50.20 with an empty database in a temporary folder, activates a workflow with the trigger, and looks at which executions were stored.
