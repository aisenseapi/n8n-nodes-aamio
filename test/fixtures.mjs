import { fileURLToPath } from 'node:url';
import { FakeAamio } from './fake-aamio.mjs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { Aamio, Keys, hex } from 'aamio';

const packageDir = resolve(process.env.AAMIO_PACKAGE_DIR || fileURLToPath(new URL('../',import.meta.url)));
const { Aamio: NodeType } = createRequire(import.meta.url)(join(packageDir,'dist/nodes/Aamio/Aamio.node.js'));
const { AamioApi } = createRequire(import.meta.url)(join(packageDir,'dist/credentials/AamioApi.credentials.js'));

export const node = new NodeType();
export const credential = new AamioApi();
export const desc = { type: 'n8n-nodes-aamio.aamio', typeVersion: 1, name: 'aamio',
  id: 'stock-alert', position: [240, 200], parameters: {} };

// Writes a code as "Connect a service" in aamio does: aamio1, then 68 bytes in base32.
export function aamioCode(seed, person) {
  const check = createHash('sha256').update('aamio-connect-v1\n' + seed + '\n' + person).digest().subarray(0, 4);
  const bytes = [...Buffer.from(seed, 'hex'), ...Buffer.from(person, 'base64url'), ...check];
  const bits = bytes.map(b => b.toString(2).padStart(8, '0')).join('').padEnd(545, '0');
  return 'aamio1' + bits.match(/.{5}/g).map(b => 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(b, 2)]).join('');
}

export function context(creds, input, httpRequest, { signal, soft = false } = {}) {
  const rows = Array.isArray(input) ? input : [input];
  return {
    getCredentials: async (_, i) => Array.isArray(creds) ? creds[i] : creds,
    getInputData: () => rows.map(() => ({ json: {} })),
    getNodeParameter: (name,i,fallback) => rows[i][name] ?? fallback,
    getNode: () => desc, continueOnFail: () => soft, getExecutionCancelSignal: () => signal,
    helpers: { httpRequest },
  };
}

// What a network, a proxy or a busy service may answer for a while.
export const passing = [() => { throw Error('socket hang up'); }, () => ({ statusCode: 429, body: '{}' }),
  () => ({ statusCode: 502, body: '<html>' }), () => ({ statusCode: 200, body: '<html>' })];

// A pause between two reads is seconds long. Keep what was asked for, and do not sit through it.
export function quick(t) {
  const pauses = [], real = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => {
    pauses.push(ms);
    return real(run, Math.min(ms, 5), ...rest);
  });
  return pauses;
}

export async function testService() {
  const service = new FakeAamio({ now: Math.floor(Date.now()/1000) });
  const sender = Keys.generate(), keys = Keys.generate();
  const peer = new Aamio({ keys, fetch: service.fetch });
  const recipient = await peer.open({ allow: [sender.public] });
  const twoKeys = { privateKey: hex(sender.seed), recipient: keys.public };
  const code = aamioCode(twoKeys.privateKey, twoKeys.recipient);
  // with-code.test.mjs runs every test in node.test.mjs once more with a code instead of the two keys.
  const byCode = process.env.AAMIO_TEST_SETUP === 'code';
  const creds = byCode ? { connectSecret: code } : twoKeys;
  const hidden = value => {
    const text = JSON.stringify(value);
    return ![twoKeys.privateKey, code, code.slice(6, 40), code.slice(-20)].some(secret => text.includes(secret));
  };
  const requests = [];
  const control = { before: null, after: null };
  const http = async options => {
    requests.push(options);
    const { url, method, headers, body } = options;
    const replacement = await control.before?.(options);
    if (replacement) return replacement;
    const raw = await service.fetch(url, { method, headers, body });
    const res = { statusCode: raw.status, body: await raw.text(), headers: Object.fromEntries(raw.headers) };
    return await control.after?.(options, res) ?? res;
  };
  const question = async () => (await peer.read(recipient)).messages.at(-1).json;
  const reply = async (body, encrypted = true) => {
    const q = await question();
    const tag = q.reply_to.slice(0,6).toUpperCase();
    return peer.send(q.reply_to, typeof body === 'function' ? body(tag) : body,
      { sign: true, encryptTo: encrypted ? sender.public : null });
  };
  const run = async (changes = {}, flags) => {
    const op = { operation: 'ask', message: 'Need four tripods?', options: { address: recipient.w }, ...changes };
    const [[out]] = await node.execute.call(context(creds, op, http, flags));
    return out.json;
  };
  return { node, service, sender, keys, peer, recipient, creds, twoKeys, code, byCode, hidden, http, control, requests, question, reply, run };
}

// Optional n8n-core fixture. Use the same loader and HTTP helper as the editor.
export async function loadFromCore(dir = packageDir) {
  const require = createRequire(import.meta.url);
  const { PackageDirectoryLoader } = require('n8n-core');
  const loader = new PackageDirectoryLoader(dir);
  await loader.loadAll();
  const { getRequestHelperFunctions } = require(join(require.resolve('n8n-core'), '..',
    'execution-engine/node-execution-context/utils/request-helpers/factory.js'));
  return { nodeType: loader.nodeTypes.aamio.type, credential: loader.credentialTypes.aamioApi.type,
    httpRequest: getRequestHelperFunctions({},desc,{}).httpRequest };
}
