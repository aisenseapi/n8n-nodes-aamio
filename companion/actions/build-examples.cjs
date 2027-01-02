"use strict";
// Writes the six templates, and local-actions.json with both directions in one workflow. Each step asks the local service for one
// file action, and lets the flow go on only after a fresh receipt.
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { project } = require("./validate.cjs");

const MODES = {
  direct: ["Direct only", 240000, "Files up to 16 KiB go directly. Storage is off."],
  auto: ["Auto", 420000, "AiSense Storage"],
  custom: ["Custom", 420000, "the storage that the slot names"],
};
const FILES = {
  send: ["Send approved file", "field-001", "db9c0473-41ff-4df7-8fc7-ed609c71f2f1"],
  receive: ["Receive expected file", "field-002", "db9c0473-41ff-4df7-8fc7-ed609c71f2f2"],
};

const write = (name, workflow) => writeFileSync(join(__dirname, name + ".json"), JSON.stringify(workflow, null, 2) + "\n");
const direct = {};

for (const [mode, [label, timeout, storage]] of Object.entries(MODES)) {
  for (const [action, [title, slot, id]] of Object.entries(FILES)) {
    const request = { action, slot, ...(mode === "direct" ? {} : { mode }) };
    const manual = { parameters: {}, id: "3aa77849-8532-421f-94dd-629ce8d80ee7", name: "Manual check",
      type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 200] };
    const http = {
      parameters: {
        method: "POST", url: "http://127.0.0.1:8734/v1/actions",
        authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
        sendBody: true, contentType: "json", specifyBody: "json", jsonBody: JSON.stringify(request),
        options: { timeout, redirect: { redirect: { followRedirects: false } }, response: { response: { responseFormat: "json" } } },
      },
      id, name: title, type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [280, 200], notesInFlow: true,
      notes: "Choose the Header Auth credential with the token of the local service. Keep Retry On Fail off.",
      retryOnFail: false,
    };
    const guard = { name: "Check fresh receipt", type: "n8n-nodes-base.code", typeVersion: 2, position: [580, 200],
      id: "b31c0dea-ab53-4d1f-8ff3-4bf504ea8001",
      parameters: { mode: "runOnceForEachItem",
        jsCode: project.toString() + "\nreturn {json:project(" + JSON.stringify(request) + ", $json)};" } };
    const content = [
      "# " + title + "\n" + label + ". " + (mode === "direct" ? storage :
        "Files up to 16 KiB go directly, and up to 16 MiB as an encrypted copy in " + storage + ". Both ends must allow it."),
      "Needs [aamio-automation](https://pypi.org/project/aamio-automation/) on the machine n8n runs on, with the slot `" + slot +
        "` approved in its `policy.json`. Give " + title + " a Header Auth credential with the name `Authorization` and the value " +
        "`Bearer TOKEN`, where TOKEN is the one in its `access.json`. Then connect Manual check to it.",
      action === "receive" ?
        "Start this before the sender. There are then two minutes to start the other end." :
        "Start the receiver first. There are then two minutes to start this one.",
      "Go on only when `usable` is `true`: the file was saved now, and not in an earlier run. `refused` most often means that nobody " +
        "was at the other end, and the slot can be run again. On `unknown`, ask the other end before anything is sent again.",
      ...(mode === "direct" ? [] : ["`cleanup` says what became of the encrypted copy. After a lost answer it may remain."]),
    ].join("\n\n");
    const note = { name: "Local operator setup", id: "93375253-4aba-49d1-943a-532238d5da33", type: "n8n-nodes-base.stickyNote",
      typeVersion: 1, position: [0, -260], parameters: { width: 750, height: 400, content } };
    const workflow = { name: "aamio • " + title + " · " + label, nodes: [manual, http, guard, note], active: false,
      connections: { [title]: { main: [[{ node: guard.name, type: "main", index: 0 }]] } },
      settings: { executionOrder: "v1" }, pinData: {} };
    write(action + (mode === "direct" ? "" : "-" + mode), workflow);
    if (mode === "direct") direct[action] = { manual, http, guard, note };
  }
}

const { send, receive } = direct;
const sent = { ...send.guard, name: "Check sent file" };
const received = { ...receive.guard, name: "Check received file", id: "b31c0dea-ab53-4d1f-8ff3-4bf504ea8002", position: [580, 480] };
const content = [
  "# Send or receive an approved file\n" + MODES.direct[0] + ". " + MODES.direct[2],
  "Needs [aamio-automation](https://pypi.org/project/aamio-automation/) on the machine n8n runs on. `field-001` is the slot of the " +
    "sender and `field-002` the slot of the receiver, each approved in the `policy.json` of its own machine. Give the step you use a " +
    "Header Auth credential with the name `Authorization` and the value `Bearer TOKEN`, where TOKEN is the one in its `access.json`. " +
    "Then connect Manual check to that step, and to no other.",
  "Start the receiver first. There are then two minutes to start the sender.",
  "Go on only when `usable` is `true`: the file was saved now, and not in an earlier run. `refused` most often means that nobody " +
    "was at the other end, and the slot can be run again. On `unknown`, ask the other end before anything is sent again.",
].join("\n\n");
write("local-actions", {
  name: "aamio • Send or receive an approved file · " + MODES.direct[0],
  nodes: [send.manual, send.http, sent, { ...receive.http, position: [280, 480] }, received,
    { ...send.note, parameters: { ...send.note.parameters, content } }],
  active: false,
  connections: Object.fromEntries([[send.http, sent], [receive.http, received]].map(([from, to]) =>
    [from.name, { main: [[{ node: to.name, type: "main", index: 0 }]] }])),
  settings: { executionOrder: "v1" }, pinData: {},
});
