import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Aamio, Keys, boardDeleteSigningInput, boardPowDigest, boardSigningInput, hashPrefix,
  powDigest, sha256hex, verify, zeroBits } from 'aamio';
import { FakeAamio } from './fake-aamio.mjs';
import { context, desc, loadFromCore, node, passing, quick } from './fixtures.mjs';

// Run the actual built (or unpacked) node with the SDK as a separate model peer.
// Both origins are simulated. The fake board checks the signed bytes and the work.
const host = 'https://aamio.at/';
const board = 'https://board.aamio.at/';
const question = 'Hvilken by ligger lengst sør, Tromsø eller Bodø?';
const answer = 'Bodø';
const ok = (body, statusCode = 200, headers = {}) => ({ statusCode, headers, body: JSON.stringify(body) });
const postId = 'abcdef234567abcdef23';
const instance = 'abcdefghijklmnop';
const tag = key => 'poke.' + hashPrefix(key);

async function fixture(options = {}) {
  const fake = new FakeAamio({ now: Math.floor(Date.now() / 1000) });
  const keys = Keys.generate();
  const bot = new Aamio({ keys, fetch: fake.fetch });
  const other = new Aamio({ keys: Keys.generate(), fetch: fake.fetch });
  const door = await bot.open({ allow: ['*'], ttl: 900 });
  fake.threads.get(door.w).instance = instance;
  const link = 'https://poke.aamio.at/' + hashPrefix(keys.public) + '#key=' + keys.public;
  const requests = [], questions = [], posts = [], removed = [];
  const controller = new AbortController();
  const proof = options.bits ?? 0;
  const wire = async req => {
    const { url, headers, body, method } = req;
    const early = await options.before?.({ req, fake, controller, door, posts });
    if (early) return early;
    // As aamio.at does it: an empty 200 to a HEAD that accepts JSON, and the redirect to every other HEAD.
    if (url === host + 'ask') return headers.Accept.includes('application/json')
      ? { statusCode: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '' }
      : ok(null, 302, { location: options.location ?? link });
    if (url === board + '.well-known/aamio-board.json') return ok({ work: { advise_bits: proof } });
    if (url === board && method === 'POST') {
      const key = headers['X-Key'];
      if (!verify(key, boardSigningInput(key, body), headers['X-Sig']) ||
          zeroBits(boardPowDigest(key, sha256hex(body), headers['X-Work'])) < proof) return ok({}, 403);
      const post = { ...JSON.parse(body), id: postId, key };
      posts.push(post);
      // Work by the answering peer is simulated here. The n8n client must still meet the door's gate below.
      fake.gates.set(post.w, {});
      const hello = { text: 'Use this door', post: postId, reply_to: door.w, data: { ollama: { v: 1, kind: 'hello' } } };
      const greet = (change = {}, peer = bot, encryptTo = post.key) =>
        peer.send(post.w, { ...hello, ...change }, { sign: true, encryptTo });
      await options.hello?.({ greet, post, other, fake });
      if (!options.noHello) await greet();
      if (options.lostPoke) throw Error('injected_private_error');
      return ok(post, 201);
    }
    if (url === board + 'find' && method === 'POST') return ok({ posts });
    if (url === board + postId && method === 'DELETE') {
      if (!verify(posts.at(-1).key, boardDeleteSigningInput(postId, body), headers['X-Sig'])) return ok({}, 403);
      removed.push(postId);
      return ok({ id: postId, deleted: true });
    }
    if (url === host + door.w + '/gate') return ok(proof ? { require: { pow: { bits: proof } } } : {}, 200,
      { 'x-seconds-left': '60', 'x-instance': instance });
    if (!url.startsWith(host)) return ok({}, 403);
    if (url === host + door.w && method === 'POST') {
      if (headers['X-Expect'] !== instance || zeroBits(powDigest(door.w, headers['X-Key'], sha256hex(body), headers['X-Work'])) < proof) {
        return ok({}, 428);
      }
    }
    const raw = await fake.fetch(url, { headers, body, method });
    if (url === host + door.w && method === 'POST' && raw.ok) {
      const received = (await bot.read(door)).messages.at(-1);
      questions.push(received);
      const ask = received.json;
      const response = { text: options.answer ?? answer, re: received.sha256,
        data: { ollama: { id: ask.data.ollama.id, kind: options.kind ?? 'answer', v: 1 } } };
      const reply = (change = {}, peer = bot, encryptTo = received.from) =>
        peer.send(ask.reply_to, { ...response, ...change }, { sign: true, encryptTo });
      await options.answering?.({ reply, other, bot, fake, ask, response });
      if (!options.noAnswer) await reply();
      if (options.lostDelivery) throw Error('injected_private_error');
    }
    return { statusCode: raw.status, body: await raw.text(), headers: Object.fromEntries(raw.headers) };
  };
  const http = async req => {
    requests.push(req);
    const res = options.transport ? await options.transport(req) : await wire(req);
    return await options.after?.({ req, res, controller, fake, posts, door }) ?? res;
  };
  let credentials = 0;
  const run = async (patch = {}, { type = desc.type, count = 1, retryOnFail = false } = {}) => {
    const parameters = { operation: 'model', modelConsent: true, modelMode: 'default',
      modelPartner: '', message: question, waitSeconds: 10, ...patch };
    const ctx = context(null, Array(count).fill(parameters), http, { signal: controller.signal });
    ctx.getNode = () => ({ ...desc, type, parameters, retryOnFail });
    ctx.getCredentials = async () => { credentials++; throw Error('credentials should never be read'); };
    const [[out]] = await node.execute.call(ctx);
    assert.deepEqual(out.pairedItem, { item: 0 });
    return out.json;
  };
  const clean = () => {
    assert.equal(credentials, 0);
    assert.deepEqual([...fake.threads.keys()], [door.w]);
    assert.deepEqual(removed, posts.map(p => p.id));
  };
  return { run, wire, requests, posts, questions, clean, door, keys, link, controller };
}

test('model resolves the default once, posts a fixed poke and sends a sealed signed question once', async () => {
  const f = await fixture({ bits: 8 });
  const out = await f.run();
  assert.equal(out.status, 'answered');
  assert.equal(out.reply, answer);
  assert.equal(out.approved, null);
  assert.equal(out.partnerPrefix, hashPrefix(f.keys.public));
  assert.equal(out.replyVerified, true);
  assert.equal(out.questionSent, true);
  assert.equal(out.cleanup, 'closed');
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].tags, [tag(f.keys.public)]);
  assert.equal(f.posts[0].ttl, 600);
  assert.equal(f.posts[0].title, 'Poke');
  assert.equal(f.questions.length, 1);
  const [asked] = f.questions;
  assert.ok(asked.encrypted && asked.verified);
  assert.equal(asked.from, f.posts[0].key);
  assert.equal(asked.json.reply_to, f.posts[0].w);
  assert.equal(asked.json.text, question);
  assert.equal(asked.json.data.ollama.kind, 'ask');
  assert.match(asked.json.data.ollama.id, /^[a-f0-9]{32}$/);
  assert.equal(f.requests.filter(r => r.method === 'HEAD' && r.url === host + 'ask').length, 1);
  assert.ok(f.requests.every(r => r.disableFollowRedirect && r.maxRedirects === 0 &&
    r.timeout > 0 && r.timeout <= 15000 && r.maxResponseBodyBytes === 524288 &&
    (r.url.startsWith(host) || r.url.startsWith(board))));
  const inbox = f.requests.find(r => r.method === 'PUT');
  assert.equal(inbox.headers['X-TTL'], '900');
  assert.deepEqual(JSON.parse(inbox.body).gate.require, { pow: { bits: 16 }, per_key: 20 });
  assert.ok(f.requests.every(r => !r.headers['X-Read'] || r.url.startsWith(inbox.url)));
  for (const secret of [inbox.headers['X-Read'], f.posts[0].w, question, f.keys.public]) assert.ok(!JSON.stringify(out).includes(secret));
  assert.ok(!JSON.stringify(f.requests).includes(question));
  f.clean();
});

test('model accepts a pinned key or full link offline, never follows the link, uses a fresh sender per question', async () => {
  const f = await fixture();
  for (const modelPartner of [f.link, f.keys.public]) {
    const out = await f.run({ modelMode: 'own', modelPartner });
    assert.equal(out.reply, answer);
  }
  assert.equal(f.requests.filter(r => r.method === 'HEAD').length, 0);
  assert.notEqual(f.posts[0].key, f.posts[1].key);
  assert.notEqual(f.posts[0].w, f.posts[1].w);
  f.clean();
});

test('model refuses ambiguous destination, tool, batch, expressions, missing consent and invalid inputs before network', async () => {
  const f = await fixture();
  for (const patch of [{ modelConsent: false }, { modelConsent: '=true' }, { modelMode: '=default' },
    { modelPartner: f.link }, { modelMode: 'own', modelPartner: '=dynamic' }, { modelMode: 'own', modelPartner: 'A'.repeat(43) },
    { modelMode: 'own', modelPartner: 'https://other.invalid/' }, { modelMode: 'own', modelPartner: f.link.replace(/\/([a-f0-9])(?=[a-f0-9]{7}#)/, (_, c) => c === 'f' ? '/0' : '/f') },
    { message: ' ' }, { message: 'open https://example.invalid' }, { message: 'secret=private_marker' }, { message: 'x'.repeat(1201) },
    { waitSeconds: 0 }, { waitSeconds: 301 }, { waitSeconds: 12.5 }]) await assert.rejects(f.run(patch));
  await assert.rejects(f.run({}, { type: desc.type + 'Tool' }));
  await assert.rejects(f.run({}, { count: 2 }));
  await assert.rejects(f.run({}, { retryOnFail: true }));
  assert.equal(f.requests.length, 0);
  f.clean();
});

test('model rejects a malformed or off-site public shortcut and does not visit the Location', async () => {
  for (const location of ['https://malicious.invalid/', 'https://poke.aamio.at/12345678#key=' + 'A'.repeat(43), '/relative']) {
    const f = await fixture({ location });
    await assert.rejects(f.run());
    assert.deepEqual(f.requests.map(r => r.url), [host + 'ask']);
    f.clean();
  }
});

test('real n8n-core HTTP helper returns HEAD 302 and the intact fragment without following it (loopback only)', async t => {
  const { httpRequest } = await loadFromCore();
  const seen = [];
  const fragment = '#key=' + Keys.generate().public;
  const location = '/must-not-follow' + fragment;
  const server = createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.accept]);
    if (req.url !== '/ask') res.writeHead(418);
    else if (req.headers.accept.includes('application/json')) res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    else res.writeHead(302, { Location: location });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  let result;
  const f = await fixture({
    async before({ req }) {
      if (req.url !== host + 'ask') throw Error('Unexpected request after a non-aamio link');
      // Substitute only the destination. Even a redirect regression stays on loopback.
      result = await httpRequest({ ...req, url: 'http://127.0.0.1:' + server.address().port + '/ask' });
      return result;
    },
  });
  await assert.rejects(f.run());
  assert.deepEqual(seen, [['HEAD', '/ask', '*/*']]);
  assert.equal(result.statusCode, 302);
  assert.equal(result.headers.location, location);
  assert.equal(f.requests.length, 1);
  f.clean();
});

test('real n8n-core preserves signed bodies on POST and DELETE through the full private exchange (loopback only)', async t => {
  const { httpRequest } = await loadFromCore();
  const failures = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = {};
      for (const key of ['X-Read', 'X-Allow', 'X-TTL', 'X-Key', 'X-Sig', 'X-Work', 'X-Expect', 'X-Max-Bytes', 'X-Limit']) {
        if (req.headers[key.toLowerCase()] !== undefined) headers[key] = req.headers[key.toLowerCase()];
      }
      const url = req.url.startsWith('/board/') ? board + req.url.slice(7) : host + req.url.slice(5);
      const result = await f.wire({ url, method: req.method, headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(result.statusCode, { 'content-type': 'application/json', ...result.headers });
      res.end(result.body);
    } catch (err) {
      failures.push(err);
      res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const local = 'http://127.0.0.1:' + server.address().port;
  const f = await fixture({
    bits: 8,
    transport(req) {
      if (!req.url.startsWith(host) && !req.url.startsWith(board)) throw Error('Unexpected origin');
      const path = req.url.startsWith(host) ? '/api/' + req.url.slice(host.length) : '/board/' + req.url.slice(board.length);
      return httpRequest({ ...req, url: local + path });
    },
  });
  // Use our own pinned key, so no redirect leaves the fixture even after a future regression.
  const out = await f.run({ modelMode: 'own', modelPartner: f.keys.public });
  assert.deepEqual(failures, []);
  assert.equal(out.reply, answer);
  assert.equal(out.cleanup, 'closed');
  assert.equal(f.questions.length, 1);
  assert.equal(f.questions[0].json.text, question);
  f.clean();
});

test('model verifies signed sealed peer, greeting post, valid door, reply id, version, kind and exact envelope hash', async () => {
  const f = await fixture({
    async hello({ greet, other }) {
      await greet({ reply_to: 'https://wrong.invalid/' });
      await greet({ post: 'other' });
      await greet({}, other);
      await greet({}, undefined, null);
    },
    async answering({ reply, other, response, fake, ask }) {
      await reply({ text: 'Wrong key' }, other);
      await reply({ text: 'Unsealed' }, undefined, null);
      await reply({ text: 'Other question', re: '0'.repeat(64) });
      for (const spec of [{ id: 'other' }, { v: 2 }, { kind: 'hello' }]) {
        await reply({ text: 'Mismatched', data: { ollama: { ...response.data.ollama, ...spec } } });
      }
      await reply({ text: 'Tampered' });
      fake.threads.get(ask.reply_to).messages.at(-1).sig = 'bad';
    },
  });
  assert.equal((await f.run()).reply, answer);
  assert.equal(f.questions.length, 1);
  f.clean();
});

test('model replies are never decisions, a signed model error is never success', async () => {
  for (const [kind, status, reply] of [['answer', 'answered', 'YES'], ['error', 'model_error', null]]) {
    const f = await fixture({ answer: 'YES', kind });
    const out = await f.run();
    assert.equal(out.reply, reply);
    assert.equal(out.status, status);
    assert.equal(out.approved, null);
    assert.equal(out.replyVerified, true);
    f.clean();
  }
});

test('model recovers a lost board response and a lost send receipt without duplicating either POST', async () => {
  const f = await fixture({ lostPoke: true, lostDelivery: true });
  const out = await f.run();
  assert.equal(out.status, 'answered');
  assert.equal(out.reply, answer);
  assert.equal(f.requests.filter(r => r.url === board + 'find').length, 1);
  assert.equal(f.posts.length, 1);
  assert.equal(f.questions.length, 1);
  f.clean();
});

// Which wait a read belongs to: the greeting comes first in the inbox, the answer after it.
const phase = (req, cursor) => req.url.includes('/after/' + cursor + '/wait/');

test('model reads on after a failed read, before and after the question, and never posts or asks twice', async t => {
  const pauses = quick(t);
  for (const cursor of [0, 1]) for (const fault of passing) {
    let reads = 0;
    const f = await fixture({ before({ req }) { if (phase(req, cursor) && ++reads < 3) return fault(); } });
    const out = await f.run();
    assert.equal(out.status, 'answered');
    assert.equal(out.reply, answer);
    assert.equal(out.cleanup, 'closed');
    assert.equal(reads, 3);
    assert.equal(f.posts.length, 1);
    assert.equal(f.questions.length, 1);
    f.clean();
  }
  assert.equal(pauses.filter(ms => ms === 2000).length, 2 * 2 * passing.length);
});

test('model does not call it a timeout when the network is still gone at the end', async t => {
  quick(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const cursor of [0, 1]) {
    now = 0;
    const f = await fixture({ noAnswer: true, before({ req }) {
      if (!phase(req, cursor)) return;
      now += 3000;
      throw Error('injected_private_error');
    } });
    if (cursor) {
      const out = await f.run();
      assert.equal(out.status, 'unknown');
      assert.equal(out.questionSent, true);
    } else await assert.rejects(f.run(), /Could not confirm the aamio exchange/);
    assert.equal(f.questions.length, cursor);
    f.clean();
  }
});

test('model asks a busy door for its gate again, four times at most', async t => {
  quick(t);
  for (const [failures, asked] of [[3, 1], [4, 0]]) {
    let gates = 0;
    const f = await fixture({ before({ req, door }) {
      if (req.url === host + door.w + '/gate' && ++gates <= failures) return ok({}, 503);
    } });
    if (asked) assert.equal((await f.run()).reply, answer);
    else await assert.rejects(f.run(), /Could not confirm the aamio exchange/);
    assert.equal(gates, 4);
    assert.equal(f.questions.length, asked);
    f.clean();
  }
});

test('model says when the board refused the invitation, and takes a long answer whole', async () => {
  const refused = await fixture({ before({ req }) { if (req.url === board && req.method === 'POST') return ok({}, 429); } });
  await assert.rejects(refused.run(), /The board refused the invitation\. No question was sent\./);
  assert.ok(!refused.requests.some(r => r.url === board + 'find'));
  refused.clean();
  const text = 'Bodø ligger lengst sør. '.repeat(800).trim();
  const long = await fixture({ answer: text });
  assert.equal((await long.run()).reply, text);
  long.clean();
});

test('model rejects a lost gate, changed door and excess work without a second attempt', async t => {
  quick(t);
  for (const stop of ['gate', 'missingInstance', 'heavy', 'replaced', 'refused']) {
    const f = await fixture({
      before({ req, door }) {
        if (req.url === host + door.w + '/gate' && stop === 'gate') return ok({}, 503);
        if (req.url === host + door.w + '/gate' && stop === 'missingInstance') return ok({}, 200, { 'x-seconds-left': '30' });
        if (req.url === host + door.w + '/gate' && stop === 'heavy') {
          return ok({ require: { pow: { bits: 30 } } }, 200, { 'x-instance': instance, 'x-seconds-left': '30' });
        }
        if (req.url === host + door.w && req.method === 'POST') return ok({}, stop === 'replaced' ? 412 : 428);
      },
    });
    await assert.rejects(f.run());
    assert.equal(f.requests.filter(r => r.url === host + f.door.w && r.method === 'POST').length,
      ['gate', 'heavy', 'missingInstance'].includes(stop) ? 0 : 1);
    f.clean();
  }
});

test('model expiry before greeting, late answer, lost receipt and missing answer are distinct from success', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const [stage, status, sent] of [['hello', 'timeout', false], ['reply', 'timeout', true], ['lost', 'unknown', null]]) {
    const f = await fixture({
      lostDelivery: stage === 'lost',
      after({ req }) {
        if (req.url.includes('/after/' + (stage === 'hello' ? 0 : 1) + '/wait/')) now += 10001;
      },
    });
    const out = await f.run();
    assert.equal(out.status, status);
    assert.equal(out.questionSent, sent);
    assert.equal(out.replyVerified, false);
    assert.equal(out.approved, null);
    assert.equal(out.reply, null);
    assert.equal(f.questions.length, stage === 'hello' ? 0 : 1);
    f.clean();
  }
});

test('model cancellation still withdraws the invitation and closes its inbox without a retry', async () => {
  const f = await fixture({
    before({ req, controller }) { if (req.url.includes('/after/0/wait/')) controller.abort(); },
  });
  await assert.rejects(f.run());
  assert.equal(f.questions.length, 0);
  assert.equal(f.requests.filter(r => r.method === 'DELETE' && !r.abortSignal).length, 2);
  f.clean();
});

test('model cancellation during a board POST preserves the ID for cleanup', async () => {
  const f = await fixture({
    after({ req, controller }) { if (req.url === board && req.method === 'POST') controller.abort(); },
  });
  await assert.rejects(f.run());
  assert.equal(f.questions.length, 0);
  assert.equal(f.requests.filter(r => r.method === 'DELETE' && !r.abortSignal).length, 2);
  f.clean();
});

test('model checks the reply inbox and stops on reset, wrong instance or missing gate', async () => {
  for (const fault of ['reset', 'instance', 'gate']) {
    const f = await fixture({
      after({ req, res }) {
        if (fault === 'gate' && req.method === 'PUT') return ok({ ...JSON.parse(res.body), gate: {} }, 201);
        if (req.url.includes('/after/0/')) return ok({ ...JSON.parse(res.body), [fault]: 'wrong' });
      },
    });
    await assert.rejects(f.run());
    assert.equal(f.questions.length, 0);
    assert.equal(f.posts.length, fault === 'gate' ? 0 : 1);
    f.clean();
  }
});

test('model warns about incomplete cleanup without replacing a valid answer or leaking raw errors', async () => {
  const f = await fixture({
    before({ req }) { if (req.method === 'DELETE') throw Error('injected_private_error'); },
  });
  const out = await f.run();
  assert.equal(out.reply, answer);
  assert.equal(out.cleanup, 'unconfirmed');
  assert.equal(f.requests.filter(r => r.method === 'DELETE').length, 2);
  assert.ok(!JSON.stringify(out).includes('injected_private_error'));
});
