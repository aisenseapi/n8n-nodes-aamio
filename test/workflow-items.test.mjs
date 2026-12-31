// Run from the built 0.2.0 source root with node --test <path>/workflow-items.test.mjs.
// Uses the project's test fixtures. All contacts, traffic and replies stay in memory.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const { context, node, testService } = await import(pathToFileURL(resolve('test/fixtures.mjs')));
const approved = out => out.status === 'answered' && out.replyVerified === true && out.approved === true;

async function executeBatch(f, rows, soft = true) {
  const params = rows.map(({operation = 'ask', replyType = 'decision'}, i) => ({
    operation, replyType, message: 'Sample item ' + i, options: {address: f.recipient.w}, waitSeconds: 10,
  }));
  const ctx = context({}, params, f.http, {soft});
  // Simulate n8n resolving expressions differently per item. Record which items reached the transport.
  let current;
  const touched = new Set();
  ctx.getCredentials = async (type, idx) => {
    assert.equal(type, 'aamioApi');
    current = idx;
    return rows[idx].credentials;
  };
  ctx.helpers.httpRequest = request => {
    touched.add(current);
    return f.http(request);
  };
  ctx.getInputData = () => rows.map(() => ({json: {
    status: 'answered', replyVerified: true, approved: true, reply: 'YES',
  }}));
  const [outputs] = await node.execute.call(ctx);
  assert.equal(outputs.length, rows.length);
  assert.ok(f.hidden(outputs), 'The result must not contain a credential');
  outputs.forEach((out, i) => assert.deepEqual(out.pairedItem, {item: i}));
  return {results: outputs.map(out => out.json), touched: [...touched]};
}

test('A signed YES cannot be carried into practice, an error, a NO or a free-text YES', async () => {
  const f = await testService();
  const other = await testService();
  const responses = ['YES', 'NO', 'YES'];
  f.control.before = async request => {
    if (request.url.includes('/wait/')) await f.reply(tag => ({text: tag + ' ' + responses.shift()}));
  };
  const mixed = { ...other.twoKeys, connectSecret: f.code };
  const practice = { ...f.twoKeys, connectSecret: 'PRACTICE' };
  const {results, touched} = await executeBatch(f, [
    { credentials: mixed },
    { credentials: practice },
    { credentials: { ...f.twoKeys, connectSecret: f.code.slice(0, -1) } },
    { credentials: f.twoKeys },
    { credentials: practice, operation: 'send' },
    { credentials: mixed, replyType: 'text' },
    { credentials: practice, operation: 'identity' },
  ]);
  assert.deepEqual(touched, [0, 3, 5]);
  assert.deepEqual(results.map(r => r.status),
    ['answered', 'practice', 'error', 'answered', 'practice', 'answered', 'practice']);
  assert.deepEqual(results.map(approved), [true, false, false, false, false, false, false]);
  assert.equal(results[1].reply, null);
  assert.equal(results[1].approved, null);
  assert.equal(results[1].replyVerified, false);
  assert.equal(results[3].approved, false);
  assert.equal(results[4].messageHash, null);
  assert.equal(results[5].reply, 'YES');
  assert.equal(results[5].approved, null);
  assert.equal(results[6].senderPublicKey, null);
  assert.deepEqual(responses, []);
  assert.ok(other.hidden(results));
  assert.equal(f.requests.filter(r => r.method === 'DELETE').length, 3);
  assert.deepEqual([...f.service.threads.keys()], [f.recipient.w]);
});

test('A corrupt code stops the batch before a subsequent send when continue-on-fail is disabled', async () => {
  const f = await testService();
  await assert.rejects(executeBatch(f, [
    { credentials: { ...f.twoKeys, connectSecret: 'PRACTICE' } },
    { credentials: { ...f.twoKeys, connectSecret: f.code.slice(0, -1) }, operation: 'send' },
    { credentials: f.twoKeys, operation: 'send' },
  ], false), error => f.hidden(error.message) && /code is not complete/i.test(error.message));
  assert.equal(f.requests.length, 0);
});

test('Practice and malformed values never use valid legacy credentials, even with previous YES input', async () => {
  const f = await testService();
  const codes = ['PRACTICE', ' pRaC tIcE\n', 'PRACTIC', f.code.slice(0,-1), f.code + '!', false, 0, [], {}];
  const rows = ['identity','send','ask'].flatMap(operation => codes.map(connectSecret => ({
    operation, credentials: { ...f.twoKeys, connectSecret },
  })));
  const {results, touched} = await executeBatch(f, rows);
  assert.deepEqual(touched, []);
  assert.equal(f.requests.length, 0);
  for (const [index, out] of results.entries()) {
    assert.equal(out.status, index % codes.length < 2 ? 'practice' : 'error');
    assert.equal(approved(out), false);
    assert.equal(JSON.stringify(out).toLowerCase().includes('yes'), false);
  }
});

test('A missing or blank code deliberately reactivates previously saved real keys', async () => {
  const f = await testService();
  const rows = [undefined, null, '', ' \n\t'].map(connectSecret => ({
    operation: 'send', credentials: { ...f.twoKeys, connectSecret },
  }));
  const {results, touched} = await executeBatch(f, rows);
  assert.deepEqual(touched, [0, 1, 2, 3]);
  assert.deepEqual(results.map(out => out.status), ['sent','sent','sent','sent']);
  assert.equal((await f.peer.read(f.recipient)).messages.length, 4);
});
