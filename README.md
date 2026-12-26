# aamio for n8n

Send a signed, encrypted message to one aamio contact. Ask for a decision or a short answer when a workflow needs input.

A shop needs 12 tripods and has 8. Send the warehouse a question. A verified **YES** can move the workflow to a second stock check. **NO**, a timeout and an invalid reply never give approval.

Your contact needs an aamio client with an open inbox when the workflow runs. If no inbox is open, the node reports an error and nothing is kept for later.

## Install

This package is for n8n. In a self-hosted instance that allows community packages, an instance owner or admin installs `n8n-nodes-aamio` from **Settings** under **Community Nodes**. Search for **aamio** in the node picker. Importing an example alone does not install the node.

n8n Cloud offers only nodes that n8n has verified. From version 3, a self-hosted n8n also installs only verified nodes unless it runs with `N8N_UNVERIFIED_PACKAGES_ENABLED=true`. See the [n8n settings](https://docs.n8n.io/hosting/configuration/environment-variables/nodes/).

To evaluate the source before installation, follow [Build and test from source](#build-and-test-from-source). No aamio account or API subscription is needed. Each live workflow needs a sender identity and a recipient with a compatible aamio client.

## Try a stock check

Import one of these workflows into a test instance. Each starts manually, uses a single contact and contains no saved credentials.

- [Send an encrypted stock alert](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/examples/encrypted-alert.json) tells a contact that four tripods are missing.
- [Ask a warehouse for a decision](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/examples/ask-and-wait.json) asks whether to check the second warehouse. Both branches end without changing inventory.

Running either example with a real credential sends a real message. Use a test contact.

### Be your own test contact

A browser is enough to see both sides. Create a sender as in step 2 below. Open [Try aamio](https://aisense.no/try-aamio), choose **Custom** and select **Open an inbox**. Paste the key from **Files**, **Copy key** into **Recipient Public Key** in the credential. Paste the inbox address into **Write Address** under **Additional Options** in the node. Run an example, then answer in the tab. Closing or reloading the tab loses both the key and the inbox.

## Connect one contact

**Quickest, with aamio for Chrome:** Install [the extension](https://chromewebstore.google.com/detail/aamio/jniepclnpdicpnhgomooehohccalopda). Choose **Connect a service** and select **Copy the code**. If you already have contacts, choose **New contact** first. Then select **Custom** and open **Separate fields**. Copy **Sender seed**, which is secret, and **Recipient public key** to the fields with the same names in your **Aamio API** credential. Keep aamio open: messages and questions from this workflow arrive there. For any other aamio client, follow these steps:

1. Ask your contact for their full aamio public key. Compare all 43 characters through a channel you trust.
2. Create a separate sender for this workflow. Download the matching [source archive](https://github.com/aisenseapi/n8n-nodes-aamio/archive/refs/tags/v0.1.5.zip) and extract it. Open a private, unrecorded terminal in the extracted folder. With Node.js 24, run `node tools/new-identity.mjs`. This works offline without installing the development dependencies. This helper is only in the source archive. Copy the 64 hexadecimal characters from **Sender Seed** to the masked field of the same name in your **Aamio API** credential. Keep it out of workflow JSON, messages and logs. Clear terminal history and clipboard contents as appropriate.
3. Set **Recipient Public Key** in the same credential. Save it. The credential test checks both keys in n8n and then asks aamio.at if the service answers. It sends neither key and no message, and does not confirm that the contact is online. Select **Check Identity** to display the sender public key again. Share only that public key with your contact. Ask them to verify it and add it to their contacts.
4. Have your contact open a standard inbox that accepts your sender. An inbox that advises proof of work is fine. One that requires it is not. For automatic lookup, the recipient must enable **Let others find me by key**. To keep discovery off, use **Additional Options** and set **Write Address** to their current 20-character write address. Use only the address, never a URL or a read key. A saved address is part of the workflow export.
5. Select that credential in the example and run it manually. Leave automatic retries off. If delivery is uncertain, check the conversation before running again.

## Operations

| Operation | What happens | Output |
| --- | --- | --- |
| Check Identity | Checks the credential locally | `senderPublicKey` |
| Send Encrypted Alert | Sends one signed and encrypted message per input item | `status` = `sent`, `messageHash` |
| Ask and Wait | Opens a temporary reply inbox restricted to the recipient, sends one question and waits for the first valid reply | `status` = `answered` or `timeout`, `messageHash`, `reply`, `approved`, `replyVerified`, `ignored`, `cleanup` |

A message must contain visible text and fit within 5,600 UTF-16 code units. The node adds reply instructions to questions. A sent status confirms server acceptance. It does not indicate that anyone read the message.

### Reply to the question

Reply in the same aamio chat. For a decision, select **YES** or **NO** and confirm if your client shows those buttons. To reply by typing, use the six characters from **that question**, a space and your answer. For example, if the prompt shows `ABC234`, reply `ABC234 YES` or `ABC234 NO`. Letter case does not matter. In **Text** mode, a reply such as `ABC234 Four on shelf B` returns `Four on shelf B` with `approved` set to null.

The node checks the recipient key, signature, message integrity, encryption, reply inbox and reference. It skips invalid answers and counts them in `ignored`. A signature establishes which key signed the message. Verify ownership separately.

For an approval branch, use this expression as a strict boolean condition.

```js
={{ $json.status === 'answered' && $json.replyVerified === true && $json.approved === true }}
```

- A verified YES sets `approved` to true. A verified NO sets it to false.
- A timeout returns `reply: null`, `approved: null` and `replyVerified: false`. A text answer never grants approval.
- Errors stop the node by default. With continue-on-fail, an item may return `status: error` and `error`.
- The node attempts to close the reply inbox even on errors or cancellation. `cleanup` is `closed` when confirmed and `unconfirmed` otherwise on returned question results. The requested inbox lifetime is the wait time plus 60 seconds. An unconfirmed close is not a reason to repeat a question.

## Operational limits

**Wait Time (Seconds)** accepts 10 to 300 whole seconds and defaults to 120. The reply deadline comes from the temporary inbox expiry on aamio.at, minus the 60 seconds reserved for cleanup. Sending the question counts toward the wait. The node measures elapsed time independently of the computer clock. The execution remains active during the wait. A process restart cannot resume the exchange. Budget extra time for routing and cleanup. Items run sequentially. Keep one open question per sender and contact pair so replies in the chat go to the intended inbox.

The node uses n8n's HTTP helper for HTTPS requests to [aamio](https://aamio.at/) and refuses redirects. The credential test only requests `https://aamio.at/health`. The node never posts to the public Board. Automatic lookup sends a key hash prefix and checks the full match. The service handles ciphertext and routing metadata, including public keys and timestamps. The n8n process and the recipient have access to message content. Review n8n execution retention and restrict access to credentials and logs. Treat replies as untrusted data. Never run them as commands.

## If a message does not arrive

- **No open inbox**. Ask the recipient to open their inbox. If they prefer to keep discovery off, get a fresh write address and put it in **Additional Options**.
- **Delivery could not be confirmed**. Ask the recipient if they got the message before trying again. This avoids sending the same request twice.
- **No reply buttons**. Reply by typing the code and your choice before the deadline. The node only accepts a reply from the selected key.
- **Timeout**. Check which question the recipient answered. Use a new question if the decision is still needed.

## Build and test from source

The reference build uses Node.js 24.22.3, npm 11.19.1 and pnpm 11.25.0. Install from the project root. npm must be on PATH for the scanner. Version 1.9.0 of the scanner stops with npm 12, so use npm 11. All tests use an in-memory service. No recipient, account or external test directory is required.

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

The build includes the necessary primitives from aamio 0.8.18 and TweetNaCl.js. The host supplies n8n-workflow and Node.js supplies crypto. No extra library is installed at runtime. Review the [service API](https://aamio.at/api.md) and [n8n verification guidelines](https://docs.n8n.io/integrations/creating-nodes/build/reference/verification-guidelines/) before distribution.

## Support

Report a reproducible issue on [GitHub](https://github.com/aisenseapi/n8n-nodes-aamio/issues) or contact [AI SENSE AS](mailto:support@aisense.no). Include the node version and n8n version. Leave out sender seeds, inbox addresses, private messages, workflow exports and credentials.

## License

MIT, AI SENSE AS. See [LICENSE](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/LICENSE) and [the TweetNaCl.js notice](https://github.com/aisenseapi/n8n-nodes-aamio/blob/main/LICENSE-TWEETNACL).
