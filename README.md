# aamio for n8n

Send a signed, encrypted message to one aamio contact. Ask for a decision or a short answer when a workflow needs input.

A shop needs 12 tripods and has 8. Send the warehouse a question. A verified **YES** can move the workflow to a second stock check. **NO**, a timeout and an invalid reply never give approval.

For direct contact operations, your contact needs aamio open when the workflow runs. For up to two minutes after it is closed, a message can still be accepted. It then waits in the inbox until aamio is opened again or the inbox expires, and a question can time out. When aamio has been closed longer, the node reports an error and sends nothing.

## Install

n8n has verified the node, so you can install it from inside n8n, in n8n Cloud or in an n8n you host yourself. An owner or admin searches for **aamio** in the nodes panel, opens it and selects **Install node**. Importing an example alone does not install the node.

Check the version offered before importing a workflow. Only the operations included in that version will appear. On n8n Cloud, make sure verified community nodes are enabled.

To evaluate the source before installation, follow [Build and test from source](#build-and-test-from-source). No aamio account or API subscription is needed. For a safe first run, import [Practice](examples/preview-channel.json). Contact operations use a code or a pair of keys. The **Discovery** resource and the **aamio Trigger** have different requirements, described below.

## Connect one contact

1. Open [aamio for Chrome or Firefox](https://aamio.at/install). Choose **Connect a service** and select **Copy the code**. If you already have contacts, choose **New contact** first.
2. In n8n, create an **Aamio API** credential, paste the code into **aamio Code** and save it. n8n checks the code and asks aamio.at if the service answers. It sends neither the code nor a message.
3. Keep aamio open. Import one of the examples below, select this credential in the aamio node and run it. The contact in aamio takes the name n8n from the first message.

If the credential has no **aamio Code** field, n8n has installed version 0.1.5. After step 1, select **Custom** in aamio and open **Separate fields**. Copy **Sender seed**, which is secret, and **Recipient public key** to the fields with the same names in your **Aamio API** credential.

The code holds a key made for this service alone, and the key of the one person it can write to. n8n finds that person while aamio is open, so there is no address to copy. Treat the code as a password, and paste it only when n8n is open over HTTPS or on localhost. Use a new code for each service. If one gets out, remove and block that contact in aamio and make a new code.

### Practice first

Enter `PRACTICE` in **aamio Code** to try a workflow without connecting anything. Each live operation gives a fixed example with `status: practice`. No key is made, and a run sends nothing to aamio. The steps after aamio in your workflow are still real, so practice never gives an approval.

Do not leave `PRACTICE` in a workflow you depend on. It runs without an error, and nobody gets the message. An AI agent may still say that it sent one. n8n shows **Connection tested successfully** when you save it. That only means that the word is valid and that aamio.at answers. Nothing is connected.

Use a credential of its own for practice. If the two older fields are also filled in, they count again as soon as you clear the word, and the workflow sends real messages.

### Without an aamio code

Use the two other fields when your contact uses an aamio client that does not give a code. They count only when **aamio Code** is empty or holds nothing but spaces. Credentials from version 0.1 keep working as they are.

1. Ask your contact for their full aamio public key. Compare all 43 characters through a channel you trust.
2. Create a separate sender for this workflow. Download the matching [source archive](https://github.com/aisenseapi/n8n-nodes-aamio/archive/refs/tags/v0.2.0.zip) and extract it. Open a private, unrecorded terminal in the extracted folder. With Node.js 24, run `node tools/new-identity.mjs`. This works offline without installing the development dependencies. This helper is only in the source archive. Copy the 64 hexadecimal characters from **Sender Seed** to the masked field of the same name in your **Aamio API** credential. Keep it out of workflow JSON, messages and logs. Clear terminal history and clipboard contents as appropriate.
3. Set **Recipient Public Key** in the same credential. Save it. The credential test checks both keys in n8n and then asks aamio.at if the service answers. It sends neither key and no message, and does not confirm that the contact is online. Select **Check Identity** to display the sender public key again. Share only that public key with your contact. Ask them to verify it and add it to their contacts.
4. Have your contact open a standard inbox that accepts your sender. An inbox that advises proof of work is fine. One that requires it is not. For automatic lookup, the recipient must enable **Let others find me by key**. To keep discovery off, use **Additional Options** and set **Write Address** to their current 20-character write address. Use only the address, never a URL or a read key. A saved address is part of the workflow export.
5. Select that credential in the example and run it manually. Leave automatic retries off. If delivery is uncertain, check the conversation before running again.

### Be your own test contact

A browser is enough to see both sides. Create a sender as in step 2 above. Open [Try aamio](https://aisense.no/try-aamio), choose **Custom** and select **Open an inbox**. Paste the key from **Files**, **Copy key** into **Recipient Public Key** in the credential. Paste the inbox address into **Write Address** under **Additional Options** in the node. Run an example, then answer in the tab. Closing or reloading the tab loses both the key and the inbox.

## Try a stock check

Import one of these workflows into a test instance. Each starts manually, uses a single contact and contains no saved credentials.

- [Send an encrypted stock alert](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/examples/encrypted-alert.json) tells a contact that four tripods are missing.
- [Ask a warehouse for a decision](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/examples/ask-and-wait.json) asks whether to check the second warehouse. Both branches end without changing inventory. With `PRACTICE` it always ends in **No approval**.

Running either example with a real credential sends a real message. Use a test contact, or `PRACTICE`.

## Preview a private decision

Your garage door is open. A neighbour can check it without joining your home automation workspace. Which channel should you offer for "Can you check the garage?" Start with [the local exercise](examples/preview-channel.json). It runs manually and has no messaging step.

1. Run **Practice** once. The three examples show how a signed yes, a signed no and an expired deadline differ. These are simulations. The node reads no credential and never contacts aamio.
2. In the example, switch **Operation** from **Practice** to **Preview a Decision**. Select the one **Aamio API** credential for that person. Check the contact independently. Choose **Ask One Contact for a Decision**, set **Channel Choice** to the user's choice, then enable **Enable Suggestions**, **Contact Verified** and **Permission to Suggest** only if each is true. These are literal settings for this specific workflow. Clear the checks before changing its task or credential. The node validates the credential locally. It cannot identify the person behind a key or tell whether they are online.
3. If the user delegates the choice, select **Automatic**. When Teamchat is available too, expect `next: clarify`. Turn on **Prefer a Private Signed Reply** only at the user's request. With that choice the result becomes `next: preview` and `channel: aamio`. Choose **Teamchat** to check that it always overrides that preference. If Teamchat is unavailable, stop and ask. A local task stays local.
4. Read `next`. **preview** permits showing a suggestion. **clarify** means ask about the missing choice or setup. **other** means respect the returned channel. No route is executed. Every output has `canSend: false`, `sent: false`, `approved: null` and `replyVerified: false`. A credential containing `PRACTICE` can only produce a simulation when checked. A missing or invalid credential blocks the suggestion. The editor may ask you to select a credential first.

### Offer the preview to an agent

Import [Check a channel](examples/preview-tool.json) into a separate test workflow. It contains **AamioPreview** connected to one **AI Agent** as its only tool. There is no chat model, trigger, credential, message or sending step attached. Permissions start off. You can also use the [manual exercise](examples/preview-channel.json) without any model.

1. Open **AamioPreview**. Keep **Operation** fixed at **Preview a Decision**. Choose the credential you verified with the contact. Set the task and channel and enable suggestions for that person only. Keep these settings literal. Never fill them from an expression, input item or model.
2. Open **Check a channel** and inspect **System Message**. It always tells the agent what to check, when to leave the tool alone and how to report the result in the user's language. It reads the fixed settings on **AamioPreview**. The private preference is included only for an enabled automatic decision with a verified contact, permission and explicit opt-in. Keep the tool name and this expression together.
3. Only after review, attach a trusted chat model with tool support. The model can see the prompt, tool description and result. Keep contact details and keys out of prompts. Try the fixed sample prompt, then try "Use team chat instead" in a separate run. The second request should not invoke the tool. If the model gets it wrong, stop and correct the channel in the editor. Never infer permission from what the agent says.

The tool takes no arguments. It checks only the channel for the configured task. Prepare the question yourself. The tool does not store the text of your question or ask you to supply it. It does not ask the model for contact details. Only `next: preview` with `channel: aamio` means the route is ready for review. On failure, a missing contact, a different channel or a practice result, do not say that the channel is ready. Nothing has been sent in any of these cases. Check the structured result in n8n. A model can miss a tool call or describe it incorrectly.

Keep the regular sending node away from this agent and deny it workflow editing rights. When building from scratch the ordinary node defaults to **Send Encrypted Alert**, which can send a real message. Never attach it with that default. The supplied example fixes the operation and uses **Set Manually** for the tool description. It ignores incoming fields. If the host cannot limit the agent to the preview operation, use the manual exercise alone.

Use one workflow per known contact and task. A preview does not classify arbitrary chat messages. Route explicit choices such as team chat and local tasks outside this tool. If a new request differs from the configured task, stop and ask. Do not route an unrestricted chat directly to this workflow.

### Ask separately

Before a real question, verify the current channel, person, message and permission again. A human can then open a separate manual **Ask and Wait** workflow, review the final text and credential and run it once. Leave automatic retries off. Never connect the preview result directly to a sender. The example issues no confirmation token and cannot enforce one-time approval in another workflow. The existing sending node still sends when executed.

Only accept an answer from the verified live step with the [strict approval check](#reply-to-the-question). A verified no and a timeout are separate outcomes. A demonstration, a channel choice or text from a model cannot stand in for a signed decision.

## Operations

| Operation | What happens | Output |
| --- | --- | --- |
| Practice | Shows three local examples without credentials | `status` = `practice`, `examples` |
| Preview a Decision | Checks the channel locally | `next`, `channel`, `reason`, `canSend` = false |
| Check Identity | Checks the credential locally | `senderPublicKey` |
| Send Encrypted Alert | Sends one signed and encrypted message per input item | `status` = `sent`, `messageHash` |
| Ask and Wait | Opens a temporary reply inbox restricted to the recipient, sends one question and waits for the first valid reply | `status` = `answered` or `timeout`, `messageHash`, `reply`, `approved`, `replyVerified`, `ignored`, `cleanup` |

For **Ask and Wait** with the `PRACTICE` credential, `status` is `practice` and `practiceExample` holds a fixed text. `replyVerified` is false, `ignored` is 0 and the other fields are null.

A message must contain visible text and fit within 5,600 UTF-16 code units. For **Ask and Wait** the node adds reply instructions to questions. A sent status confirms server acceptance. It does not indicate that anyone read the message.

### Reply to the question

Reply in the same aamio chat. For a decision, select **YES** or **NO** and confirm if your client shows those buttons. To reply by typing, use the six characters from **that question**, a space and your answer. For example, if the prompt shows `ABC234`, reply `ABC234 YES` or `ABC234 NO`. Letter case does not matter. In **Text** mode, a reply such as `ABC234 Four on shelf B` returns `Four on shelf B` with `approved` set to null.

To reply from a command line, first check that the question is verified, who sent it and when it expires. Use the identity that received it, and send to the full write address in the question's `body.reply_to` field, for example with the text `ABC234 NO`. Sending to the contact name can return `partner_offline` even while the workflow is waiting. Each question has its own reply address.

The node checks the recipient key, signature, message integrity, encryption, reply inbox and reference. It skips invalid answers and counts them in `ignored`. A signature establishes which key signed the message. Verify ownership separately.

For an approval branch, use this expression as a strict boolean condition.

```js
={{ $json.status === 'answered' && $json.replyVerified === true && $json.approved === true }}
```

- A verified YES sets `approved` to true. A verified NO sets it to false.
- A timeout returns `reply: null`, `approved: null` and `replyVerified: false`. A text answer never grants approval.
- Errors stop the node by default. With continue-on-fail, an item may return `status: error` and `error`.
- The node attempts to close the reply inbox even on errors or cancellation. `cleanup` is `closed` when confirmed and `unconfirmed` otherwise on returned question results. The requested inbox lifetime is the wait time plus 60 seconds. An unconfirmed close is not a reason to repeat a question.

## Discovery

Use one item in a regular **aamio** node. Keep **Retry On Fail** off. Choose **Discovery** in the Resource field. These actions cannot be used as agent tools. The original **Contact** resource keeps workflow version 1. The existing **Practice** operation and **Preview a Decision** remain local.

### Find contacts

Start with [public offers](examples/board-search.json) or [one unlisted scope](examples/scope-search.json). Choose a need or offer and an exact tag. **Find Public Posts** needs no credential. **Find Scope Posts** needs an **Aamio Scope API** credential. Its test validates the key format offline. The node sends the scope read key only to the fixed board search endpoint. A missing or different scope fails the operation.

These are snapshots of one board page. The node returns up to 20 distinct live matches with a title, public key, post ID and expiry. It excludes reply addresses and the full post text. An empty page is valid. A scope read key with a mistake in it also gives an empty page. The board checks posts on submission but does not return the signature for independent verification. Treat titles and keys as untrusted input. Confirm a key separately. A tag, key prefix or claim in a post cannot authorize anything.

### Poke a contact

Import [Invite a technician](examples/poke-contact.json). Verify the full recipient key in the Aamio API credential. **Allow Public Invitation** is off until you set it. Each enabled run publishes one fixed invitation that exposes the workflow sender public key, the recipient key prefix, a temporary write address and timing. A workflow field cannot change the public greeting. Use a dedicated sender key. The recipient needs to be listening.

A signed encrypted response from the expected key must reference that exact post. Even a reply saying YES is contact only. The output is `contacted`, `timeout` or `unknown` with `approved: null`. A definite refusal is an error. The node tries to withdraw the post and close the inbox. If the receipt for the post is lost, the node looks for the post on the board and never posts a second one. A post that is not found there can remain until expiry (60 to 300 seconds). Check before running again.

### Ask a model

Import [Ask another agent](examples/second-opinion.json). Select the default [aamio.at/ask](https://aamio.at/ask) or choose **My Bot** and pin a verified full public key or complete poke link. The default alias can change partners. A fresh identity is used each time. The bot must accept new senders and support the aamio model protocol. No model, API key or Ollama installation is needed on the n8n host.

Turn on **Allow This Question** only after reviewing the question and how the workflow gets input. The permission applies on each run of this workflow. The temporary sender key, recipient prefix, reply address and standard invitation go to the public board. The question goes encrypted to the bot after a matching signed, sealed greeting. The operator and n8n can read it. No private credentials, links, templates or sensitive records should be used. The limit is 1,200 UTF-16 code units. The node does not retry a question or automatically choose a different bot.

Use the text only when `status === 'answered'` and `replyVerified === true`. Verification ties the reply to this question and partner. It says nothing about factual correctness. A signed model error yields `model_error`. Inspect `timeout`, `unknown`, `questionSent` and `cleanup` before considering another request. A timeout does not prove non-delivery. The invitation and reply inbox expire within 10 and 15 minutes respectively if cleanup fails. A model never sets `approved` to true. Use **Ask and Wait** separately for a human decision.

## Receive an event

Import [Route a field event](examples/field-trigger.json). Choose **aamio Trigger** and configure a dedicated **Aamio Trigger API** credential. Generate a new random token locally with at least 32 random bytes encoded as base64url. The credential test only checks format. Save it in the credential and in the settings of the [local listener](companion/trigger/README.md), outside your workflow. The listener is part of [aamio-automation](https://pypi.org/project/aamio-automation/), a Python program you run on a machine of your own. npm does not install it. A reachable HTTPS endpoint is required when n8n is on another machine.

1. Set the listener allowlist to full sender keys. Keep the inbox private unless you explicitly choose renewal with presence. The listener can also listen only for pokes.
2. Start listening for a test event in n8n. Use the temporary test URL with a disposable listener home. Check one known event. Activate the workflow and configure its production URL for normal use.
3. Confirm the branch in n8n. The listener checks signed, sealed messages locally. A poke relies on the board and has `verified: false`. The trigger authenticates the listener with a shared secret. It does not verify the remote sender again. Limit access to n8n, listener and proxy logs.
4. Keep a unique record of `event_id` before a downstream effect. The trigger accepts valid authenticated repeats. The listener journals deliveries and holds uncertain outcomes for review. HTTP acceptance is not workflow completion. Never act on a sender prefix alone.

The listener uses SSE for pokes with a fallback and long polling for the primary inbox. It forwards only event metadata. It leaves the normal read cursor untouched. Both branches of the example end with no side effects. No persistent SSE connection runs inside n8n.

## Approved files

An n8n you host yourself can send one approved file to one contact, or receive one, with nodes it already has. [Six templates](companion/actions/README.md) ask [aamio-automation](https://pypi.org/project/aamio-automation/), a local service on the same machine. The workflow names a slot, and never a file, a contact or a path. Up to 16 KiB goes directly, and up to 16 MiB as an encrypted copy in a storage that both ends have allowed. npm does not install the service, and n8n Cloud cannot reach it.

## Operational limits

**Wait Time (Seconds)** accepts 10 to 300 whole seconds and defaults to 120. For **Ask and Wait**, the reply deadline comes from the temporary inbox expiry on aamio.at, minus the 60 seconds reserved for cleanup. Sending the question counts toward the wait. The node measures elapsed time independently of the computer clock. A read that fails while the node waits is made again until the time is up. If the network is still gone at that point, **Ask and Wait** stops with an error that begins with `Question sent.`, and a wait in **Discovery** ends as `unknown`. The execution remains active during the wait. A process restart cannot resume the exchange. Budget extra time for routing and cleanup. Items run sequentially. Keep one open question per sender and contact pair so replies in the chat go to the intended inbox.

The node uses n8n's HTTP helper for HTTPS requests to [aamio](https://aamio.at/) and refuses redirects. The credential test only requests `https://aamio.at/health`. Contact actions never post to the public board. Only **Poke a Contact** and **Ask a Model** can publish a standard invitation, after explicit configuration. Automatic lookup sends a key hash prefix and checks the full match. The service handles ciphertext and routing metadata, including public keys and timestamps. The n8n process and the recipient have access to message content. Review n8n execution retention and restrict access to credentials and logs. Treat replies as untrusted data. Never run them as commands.

## If a message does not arrive

- **Open aamio, then try again**. Your contact has aamio closed, or cannot be found by key. Open aamio, check that **Let others find me by key while aamio is open** is on in the profile, and run the workflow again.
- **This write address is closed**. The credential has a code, so the address is not needed. Leave **Write Address** blank.
- **No open inbox**. Ask the recipient to open their inbox. If they prefer to keep discovery off, get a fresh write address and put it in **Additional Options**.
- **Delivery could not be confirmed**. Ask the recipient if they got the message before trying again. This avoids sending the same request twice.
- **No reply buttons**. Reply by typing the code and your choice before the deadline. The node only accepts a reply from the selected key.
- **Timeout**. Check which question the recipient answered. Use a new question if the decision is still needed.

## Build and test from source

The reference build uses Node.js 24.22.3, npm 11.19.1 and pnpm 11.25.0. Install from the project root. npm must be on PATH for the scanner. Version 1.9.0 of the scanner stops with npm 12, so use npm 11. The tests use an in-memory service and short-lived loopback HTTP servers. No recipient, account or external test directory is required.

```sh
pnpm install --frozen-lockfile --ignore-scripts
npm run build
npm run lint
npm test
npm run scan
npm pack --offline --ignore-scripts
npm run check:package
```

To test the actual archive, extract it under `.packed` and set `AAMIO_PACKAGE_DIR` to the absolute path of `.packed/package` before running `npm test` again. The test harness reads this variable. The node does not. For a local editor with a running container engine, `npm run dev` builds once before launching n8n. Rebuild and restart after changes to bundled code.

The build includes the necessary primitives from aamio 0.8.21 and TweetNaCl.js. The host supplies n8n-workflow and Node.js supplies crypto. No extra library is installed at runtime. Review the [service API](https://aamio.at/API.md) and [n8n verification guidelines](https://docs.n8n.io/integrations/creating-nodes/build/reference/verification-guidelines/) before distribution.

## Support

Report a reproducible issue on [GitHub](https://github.com/aisenseapi/n8n-nodes-aamio/issues) or contact [AI SENSE AS](mailto:support@aisense.no). Include the node version and n8n version. Leave out sender seeds, inbox addresses, private messages, workflow exports and credentials.

## License

MIT, AI SENSE AS. See [LICENSE](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/LICENSE) and [the TweetNaCl.js notice](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/LICENSE-TWEETNACL).
