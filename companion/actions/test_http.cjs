'use strict';
// Run the installed n8n HTTP Request node with test credentials and the actual n8n request helper.
const assert = require('node:assert/strict');
const { join } = require('node:path');
const modules = process.env.N8N_TEST_MODULES;
const { HttpRequestV3 } = require(join(modules, 'n8n-nodes-base/dist/nodes/HttpRequest/V3/HttpRequestV3.node.js'));
const { proxyRequestToAxios } = require(join(modules, 'n8n-core/dist/execution-engine/node-execution-context/utils/request-helpers/legacy-request-adapter.js'));
const workflow = require('./local-actions.json');
const token = process.env.TEST_LOCAL_BEARER;
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 1024 && port < 65536);
assert.match(token, /^[a-f0-9]{64}$/);

async function run(node) {
  assert.equal(node.parameters.url, 'http://127.0.0.1:8734/v1/actions');
  node.parameters.url = 'http://127.0.0.1:' + port + '/v1/actions';
  const context = {
    getNode: () => node,
    getInputData: () => [{ json: {} }],
    getCredentials: async (name) => {
      assert.equal(name, 'httpHeaderAuth');
      return { name: 'Authorization', value: 'Bearer ' + token };
    },
    getNodeParameter: (name, _, fallback) => name.split('.').reduce((p, field) => p?.[field], node.parameters) ?? fallback,
    getExecutionCancelSignal: () => undefined,
    continueOnFail: () => false,
    getMode: () => 'trigger',
    isToolExecution: () => false,
    getContext: () => ({}),
    sendMessageToUI: (data) => assert(!JSON.stringify(data).includes(token)),
    helpers: { request: async (request) => {
      assert.equal(request.uri ?? request.url, node.parameters.url);
      assert(!request.followAllRedirects && !request.followRedirect);
      return proxyRequestToAxios(undefined, undefined, node, request);
    } },
  };
  const [[{ json }]] = await HttpRequestV3.prototype.execute.call(context);
  assert.equal(json.ok, true);
  assert.equal(json.action, JSON.parse(node.parameters.jsonBody).action);
  assert(!JSON.stringify(json).includes(token));
  console.log(json.status);
}

(async () => {
  for (const node of workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest')) await run(node);
})().catch((e) => {
  console.error(e.name, String(e.message).replaceAll(token, '[redacted]'));
  process.exitCode = 1;
});
