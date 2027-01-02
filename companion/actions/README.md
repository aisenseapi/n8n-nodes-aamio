# Approved files from self-hosted n8n

A workflow can send one approved file to one contact, or receive one. It asks [aamio-automation](https://pypi.org/project/aamio-automation/), a local service on the machine n8n runs on, with n8n's own HTTP Request node.

The workflow names a slot, such as `field-001`, and never a file, a contact or a path. What the slot means is decided beforehand, in a private folder on that machine. The aamio node is not needed for this. n8n Cloud cannot reach the service.

| Mode | Send | Receive |
| --- | --- | --- |
| Direct only, up to 16 KiB | [send.json](send.json) | [receive.json](receive.json) |
| Auto, up to 16 MiB | [send-auto.json](send-auto.json) | [receive-auto.json](receive-auto.json) |
| Custom, up to 16 MiB | [send-custom.json](send-custom.json) | [receive-custom.json](receive-custom.json) |

[local-actions.json](local-actions.json) has both directions in one workflow, for Direct only.

## Set it up

1. At both ends, install the service, make a profile, approve the file and start the service. [Send a file](https://github.com/aisenseapi/aamio-python/blob/main/programs/automation/README.md#send-a-file) shows each step. The templates use `field-001` for the sender and `field-002` for the receiver.
2. In n8n, create a **Header Auth** credential with the name `Authorization` and the value `Bearer TOKEN`, where TOKEN is `token` in `profile/access.json`. Keep it out of the workflow itself.
3. Import one template at each end, and choose the credential in the HTTP Request node.
4. If your slot has another name, change it in both the HTTP Request node and the Code node.
5. Connect **Manual check** to the HTTP Request node. Start the receiver first. There are then two minutes to start the sender.

Go on in your workflow only when the Code node gives `usable: true`. The file was then saved in this run. A repeated request, a failure and an unknown outcome give `false`, and `status` says which. [What the answer means](https://github.com/aisenseapi/aamio-python/blob/main/programs/automation/README.md#what-the-answer-means) lists them all. If nothing answers at the port, or the token is wrong, n8n stops at the HTTP Request node with its own error.

Keep **Retry On Fail** off. Never let a message, a model or a public webhook choose the slot or start the step.

In a container, n8n and the service must share a network namespace. The templates are tested with n8n 2.50.20 in one process. Queue workers, and task runners in a process of their own, have not been tried.

## If you used the program that was here

`actions.py` was an earlier version of the same service. It is still in [the source of version 0.2.0](https://github.com/aisenseapi/n8n-nodes-aamio/tree/v0.2.0/companion/actions).

To change over, make a new profile with `aamio-automation init`, and approve the files there under new slot names. The token is now in `access.json`, and `AAMIO_N8N_TOKEN` is no longer read. The service does not check aamio's guide. `aamio guide verify` does that, and needs no profile.

## Build the templates again

`node build-examples.cjs` writes them from [validate.cjs](validate.cjs), which is the check in the Code node. `npm test` at the top of this repository fails when a template and its source differ.
