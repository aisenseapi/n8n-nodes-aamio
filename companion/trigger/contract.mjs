// Standalone interoperability test. The n8n host functions are adapters on loopback.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';

const root = process.argv[2] || resolve(import.meta.dirname, '../../source');
const { AamioTrigger } = createRequire(import.meta.url)(resolve(root, 'dist/nodes/Aamio/AamioTrigger.node.js'));
const trigger = new AamioTrigger();
const token = randomBytes(32).toString('base64url');
const received = [];
const codes = [];
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/webhook/test/aamio-events');
    assert.equal(req.method, 'POST');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result = await trigger.webhook.call({
      getHeaderData: () => req.headers,
      getBodyData: () => body,
      getCredentials: async (name) => {
        assert.equal(name, 'aamioTriggerApi');
        return { token };
      },
      getResponseObject: () => ({
        status: (code) => ({ end: () => { codes.push(code); res.writeHead(code).end(); } }),
      }),
    });
    if (result.noWebhookResponse) {
      assert.equal(result.workflowData, undefined);
      return;
    }
    const event = result.workflowData[0][0].json;
    const evidence = event.kind === 'message' ? 'listener_checked_signature' : 'board_attested';
    assert.deepEqual(event, { ...body, evidence, approved: null });
    received.push(event.kind);
    codes.push(200);
    res.writeHead(200).end();
  } catch (error) {
    console.error(error.name);
    process.exitCode = 1;
    if (!res.headersSent) res.writeHead(500).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const webhook = 'http://127.0.0.1:' + server.address().port + '/webhook/test/aamio-events';
  const check = spawn('python', ['-B', 'contract.py'], {
    cwd: import.meta.dirname, stdio: ['pipe', 'inherit', 'inherit'], timeout: 30000,
  });
  check.stdin.end(JSON.stringify({ token, webhook }));
  const [exit] = await once(check, 'close');
  assert.equal(exit, 0);
  assert.deepEqual(received, ['message', 'poke']);
  assert.deepEqual(codes, [200, 200, 403, 400, 400]);
  console.log('Compiled trigger contract OK. 2 admitted, 3 rejected, 0 approvals.');
} finally {
  server.close();
}
