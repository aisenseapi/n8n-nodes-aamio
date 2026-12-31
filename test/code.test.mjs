import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Keys, hashPrefix, hex } from 'aamio';
import { aamioCode, context, credential, loadFromCore, node, testService } from './fixtures.mjs';

// The fixed example in the description of the code. The keys are only for tests.
const seed = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const person = 'Kay64UG8yvCyLhqU000LxzYeUm0L_hLIl5S8kyKWbdc', sender = 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg';
const code = 'aamio1aaaqeayeaudaocajbifqydiob4ibceqtcqkrmfyydenbwha5dypstlf24fa3zsxqwixbvfgtjuf4onq6kjwqx7qszclzjpeteklg3v54ktvek';
// The credential test reads the code as a run does. What n8n then asks for is the same bare request every time.
const health = { baseURL: 'https://aamio.at', url: '/health', method: 'GET' };
const check = async data => assert.deepEqual(await credential.authenticate(data, structuredClone(credential.test.request)), health);
const operations = [{ operation: 'identity' }, { operation: 'send', message: 'Four tripods are missing.' },
  { operation: 'ask', message: 'Check the second warehouse?', replyType: 'decision', waitSeconds: 120 },
  { operation: 'ask', message: 'Where are they?', replyType: 'text', waitSeconds: 10 }];
const run = async (data, input, http = () => { throw Error('Nothing may be sent.'); }) => {
  const [out] = await node.execute.call(context(data, input, http));
  return Array.isArray(input) ? out : out[0].json;
};

test('the fixed example gives the two keys, also with spaces, line breaks and capitals', async () => {
  assert.equal(aamioCode(seed, person), code);
  for (const same of [code, ' ' + code + '\n', code.toUpperCase(), code.slice(0, 50) + '\r\n  ' + code.slice(50)]) {
    await check({ connectSecret: same });
    assert.deepEqual(await run({ connectSecret: same }, { operation: 'identity' }), { senderPublicKey: sender });
    const asked = [];
    await assert.rejects(run({ connectSecret: same }, { operation: 'send', message: 'Hello' }, async r => {
      asked.push(r);
      return { statusCode: 200, headers: {}, body: '{"matches":[]}' };
    }), e => e.message === 'Open aamio, then try again.');
    assert.deepEqual(asked.map(r => [r.url, r.body]), [['https://aamio.at/p/lookup', JSON.stringify({ prefixes: [hashPrefix(person)] })]]);
  }
});

test('a code that cannot be read stops everything. It never falls back to the two keys, and the error never repeats it', async () => {
  const f = await testService();
  const swap = i => code.slice(0, i) + (code[i] === 'a' ? 'b' : 'a') + code.slice(i + 1);
  for (const bad of [7, true, {}, [code], 'aamio1', code.slice(6), code.slice(0, -1), code + 'a', code.replace('aamio1', 'aamio2'),
    code.slice(0, -1) + 'l', code.replace('q', '1'), person, seed, 'PRACTICE!', 'PRACTICES', 'PRACTICE' + code, ...[6, 20, 57, 80, 110, 113].map(swap)]) {
    for (const older of [{}, f.twoKeys]) {
      const message = 'This aamio code is not complete. Copy all of it again, or make a new one in aamio.';
      await assert.rejects(check({ ...older, connectSecret: bad }), e => e.message === message);
      for (const input of operations) await assert.rejects(run({ ...older, connectSecret: bad }, input), e => e.message === message);
    }
  }
});

test('the code decides alone, and the two keys count only when it is empty', async () => {
  const f = await testService(), other = Keys.generate(), stranger = { privateKey: hex(other.seed), recipient: person };
  const is = async (data, key) => {
    await check(data);
    assert.deepEqual(await run(data, { operation: 'identity' }), { senderPublicKey: key });
  };
  for (const older of [{}, { privateKey: '', recipient: '' }, stranger, { privateKey: 'damaged', recipient: 'damaged' }]) {
    await is({ ...older, connectSecret: f.code }, f.sender.public);
    await check({ ...older, connectSecret: 'PRACTICE' });
  }
  for (const empty of [undefined, null, '', '  \n\t ']) {
    await is({ ...stranger, connectSecret: empty }, other.public);
    for (const keys of [{}, { privateKey: stranger.privateKey }, { recipient: person }, { privateKey: '', recipient: '' }, { ...stranger, recipient: '' }]) {
      const message = 'Paste your aamio code, or fill in both keys.';
      await assert.rejects(check({ ...keys, connectSecret: empty }), e => e.message === message);
      for (const input of operations) await assert.rejects(run({ ...keys, connectSecret: empty }, input), e => e.message === message);
    }
  }
  await assert.rejects(check(undefined), e => e.message === 'Paste your aamio code, or fill in both keys.');
});

test('a credential saved before the code existed keeps both keys when n8n fills in the new field', async () => {
  const { NodeHelpers } = createRequire(import.meta.url)('n8n-workflow');
  const { credential } = await loadFromCore(), f = await testService();
  // n8n reads a stored credential this way before a node gets it. A field that hid the others would drop them here.
  const stored = NodeHelpers.getNodeParameters(credential.properties, f.twoKeys, true, false, null, null);
  assert.deepEqual(stored, { connectSecret: '', ...f.twoKeys });
  assert.deepEqual(await run(stored, { operation: 'identity' }), { senderPublicKey: f.sender.public });
  assert.ok(credential.properties.every(p => !p.required && !p.displayOptions));
});

test('practice makes no request, never looks like an answer and always says the same', async () => {
  const practiceExample = 'Practice only. Nothing was sent. In real use, your contact answers here.';
  const asked = { status: 'practice', practiceExample, messageHash: null, reply: null, approved: null, replyVerified: false, ignored: 0, cleanup: null };
  const expected = [{ status: 'practice', practiceExample, senderPublicKey: null }, { status: 'practice', practiceExample, messageHash: null }, asked, asked];
  for (const word of ['PRACTICE', ' practice\n', 'Practice']) {
    const out = await run({ connectSecret: word }, operations);
    assert.deepEqual(out, expected.map((json, item) => ({ json, pairedItem: { item } })));
    // A later step may change one of them without touching the other.
    assert.notEqual(out[2].json, out[3].json);
    assert.doesNotMatch(JSON.stringify(out), /yes|tripods|warehouse|sent"|answered/i);
  }
});

test('practice stops at a setting that would stop a real run', async () => {
  const f = await testService();
  for (const wrong of [{ message: ' ' }, { message: '?'.repeat(5601) }, { waitSeconds: 9 }, { waitSeconds: 20.5 }, { replyType: 'other' }, { operation: 'bad' },
    { options: { address: 'https://evil.invalid' } }]) {
    const input = { ...operations[2], ...wrong };
    let real;
    await assert.rejects(run(f.twoKeys, input), e => { real = e.message; return true; });
    await assert.rejects(run({ connectSecret: 'PRACTICE' }, input), e => e.message === real);
  }
});

test('every item answers for itself, so a yes never reaches the next one', async () => {
  const f = await testService(), other = await testService(), answers = ['YES', 'NO', 'YES'];
  f.control.before = async r => { if (r.url.includes('/wait/')) await f.reply(tag => ({ text: tag + ' ' + answers.shift() })); };
  const ask = { operation: 'ask', message: 'Check the second warehouse?', replyType: 'decision', waitSeconds: 10, options: { address: f.recipient.w } };
  const rows = [
    [{ ...other.twoKeys, connectSecret: f.code }, ask, { status: 'answered', reply: 'YES', approved: true, replyVerified: true }],
    [{ ...f.twoKeys, connectSecret: 'PRACTICE' }, ask, { status: 'practice', reply: null, approved: null, replyVerified: false }],
    [{ ...f.twoKeys, connectSecret: f.code.slice(0, -1) }, ask, { status: 'error', approved: undefined, replyVerified: undefined }],
    [f.twoKeys, ask, { status: 'answered', reply: 'NO', approved: false, replyVerified: true }],
    [{ connectSecret: f.code }, { ...ask, replyType: 'text' }, { status: 'answered', reply: 'YES', approved: null, replyVerified: true }],
    [{ connectSecret: 'PRACTICE' }, { ...ask, operation: 'send' }, { status: 'practice', messageHash: null, approved: undefined }],
    [f.twoKeys, { ...ask, options: { address: 'x' } }, { status: 'error', approved: undefined }],
  ];
  const [out] = await node.execute.call(context(rows.map(r => r[0]), rows.map(r => r[1]), f.http, { soft: true }));
  assert.deepEqual(out.map(o => o.pairedItem.item), rows.map((_, i) => i));
  rows.forEach(([, , expected], i) => { for (const [name, value] of Object.entries(expected)) assert.equal(out[i].json[name], value, i + ' ' + name); });
  assert.deepEqual(answers, []);
  assert.ok(f.hidden(out) && other.hidden(out));
  // Without continue-on-fail, a damaged code stops the run before anything later is sent.
  const sent = f.requests.length, send = { ...ask, operation: 'send' };
  await assert.rejects(node.execute.call(context([rows[1][0], rows[2][0], f.twoKeys], [send, send, send], f.http)), /This aamio code is not complete/);
  assert.equal(f.requests.length, sent);
});
