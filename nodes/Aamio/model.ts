import { randomBytes } from 'node:crypto';
import { boardAdvisedBits, boardDeleteSigningInput, boardPowDigest, boardSigningInput, checkMessage,
  deriveAddress, gatePlan, hashPrefix, isEnvelope, newId, powDigest, sha256hex, threadSigningInput, zeroBits } from 'aamio';
import type { Keys, StoredMessage } from 'aamio';
import { sleep } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { identity, UserError } from './exchange';

// The data.ollama v1 exchange from aamio ask. Keep the private read key in this call only.
const service = 'https://aamio.at/';
const board = 'https://board.aamio.at/';
const link = /^https:\/\/poke\.aamio\.at\/([0-9a-f]{8})#key=([A-Za-z0-9_-]{43})$/;
const address = (v: unknown): v is string => typeof v === 'string' && /^[a-z2-7]{20}$/.test(v);
type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => typeof v === 'object' && !!v && !Array.isArray(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
type Settings = { mode: 'default' | 'own'; partner: string; text: string; seconds: number };
const stopped = () => new UserError('Execution cancelled. A question already sent may still arrive.');
const unavailable = () => new UserError('Could not confirm the aamio exchange. Check the network and the selected service before trying again.');
export class Deadline extends Error {}

// Limit work and yield between batches. A remote gate cannot occupy the event loop indefinitely.
export async function work(bits: number, key: string, body: string, check: () => void, door?: string): Promise<Record<string, string>> {
  if (!integer(bits) || bits < 0 || bits > 18) throw unavailable();
  if (!bits) return {};
  const hash = sha256hex(body);
  for (let n = 0; n < 2 ** 22; n++) {
    if (n % 2048 === 0) {
      if (n) await sleep(1);
      check();
    }
    const nonce = String(n);
    const digest = door ? powDigest(door, key, hash, nonce) : boardPowDigest(key, hash, nonce);
    if (zeroBits(digest) >= bits) return { 'X-Work': nonce };
  }
  throw unavailable();
}

export function transport(ctx: IExecuteFunctions, deadline: number) {
  const signal = ctx.getExecutionCancelSignal();
  function check() {
    if (signal?.aborted) throw stopped();
    if (performance.now() >= deadline) throw new Deadline();
  }
  async function request(method: 'HEAD' | 'GET' | 'PUT' | 'POST' | 'DELETE', url: string,
      headers: Record<string, string> = {}, body?: string) {
    const cleanup = method === 'DELETE';
    if (!cleanup) check();
    if (!url.startsWith(service) && !url.startsWith(board)) throw unavailable();
    const timeout = cleanup ? 4000 : Math.max(1, Math.min(method === 'HEAD' ? 5000 : 15000, Math.ceil(deadline - performance.now())));
    const options: IHttpRequestOptions = {
      url, method, timeout, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body } : {}), abortSignal: cleanup ? undefined : signal,
      encoding: 'text', returnFullResponse: true, ignoreHttpStatusErrors: true, maxResponseBodyBytes: 512 * 1024,
      disableFollowRedirect: true, maxRedirects: 0,
    };
    let res: { statusCode?: number; body?: unknown; headers?: Row } | undefined;
    try { res = await ctx.helpers.httpRequest(options); } catch {
      // Neither the transport exception nor its headers can be returned to an execution log.
      if (!cleanup) check();
    }
    // Preserve a returned board ID even if cancellation raced with the response.
    // It is needed for withdrawal. The next non-cleanup step still checks the deadline.
    if (!cleanup && !(method === 'POST' && url === board)) check();
    const status = Number(res?.statusCode) || 0;
    let parsed: unknown = res?.body;
    try { if (typeof parsed === 'string') parsed = JSON.parse(parsed); } catch { parsed = null; }
    const data = row(parsed) && !parsed.error && !parsed.isError ? parsed : null;
    const header = (name: string): unknown => res?.headers?.[name.toLowerCase()] ?? res?.headers?.[name];
    return { status, data, header };
  }
  // Makes a read again while it fails for now: no answer, too many requests, a server error or a page that is not JSON.
  // What is already out stays out meanwhile, so a wait ends when the time is up and not before.
  async function again(read: () => ReturnType<typeof request>, tries = Infinity) {
    let failed = false;
    try {
      while (true) {
        const answer = await read();
        const { status, data } = answer;
        failed = !status || status === 429 || status >= 500 || (status === 200 && !data);
        if (!failed || tries-- < 1) return answer;
        await sleep(Math.min(2000, Math.max(0, deadline - performance.now())), signal);
      }
    } catch (error) {
      throw failed && error instanceof Deadline ? unavailable() : error;
    }
  }
  return { check, request, again, signal };
}
type Net = ReturnType<typeof transport>;

// Posts one public invitation. When the answer is lost, the board is asked if it has it. It is never posted twice.
export async function publish({ request, again }: Net, keys: Keys, w: string, tag: string, body: string, proof: Record<string, string>) {
  const ours = (p: unknown): p is Row & { id: string } => row(p) && address(p.id)
    && p.kind === 'need' && p.key === keys.public && p.w === w && Array.isArray(p.tags) &&
    p.tags.length === 1 && p.tags[0] === tag && p.scope === undefined;
  const { status, data } = await request('POST', board, {
    'X-Key': keys.public, 'X-Sig': keys.sign(boardSigningInput(keys.public, body)), ...proof,
  }, body);
  if ((status === 200 || status === 201) && ours(data)) return { id: data.id, refused: false };
  if (status >= 400 && status < 500) return { id: '', refused: true };
  const found = await again(() => request('POST', board + 'find', {}, JSON.stringify({ key: keys.public, tags: [tag] })), 3);
  const matches = found.status === 200 && Array.isArray(found.data?.posts) ? found.data.posts.filter(ours) : [];
  return { id: matches.length === 1 ? matches[0].id : '', refused: false };
}

async function resolvePartner({ request }: Net, { mode, partner }: Settings) {
  let value: unknown = partner.trim();
  if (mode === 'default') {
    if (value) throw new UserError('Clear the custom partner or select your own bot.');
    // A request that accepts JSON gets no redirect from this address.
    const alias = await request('HEAD', service + 'ask', { Accept: '*/*' });
    value = alias.status === 302 ? alias.header('Location') : null;
    if (typeof value !== 'string' || !link.test(value)) {
      throw new UserError('Could not verify the public model link. No invitation was posted.');
    }
  }
  if (typeof value !== 'string') throw unavailable();
  const match = link.exec(value);
  const sender = identity(randomBytes(32).toString('hex'), match ? match[2] : value);
  if (match && hashPrefix(sender.partner) !== match[1]) throw new UserError('The bot link does not match its key.');
  return sender;
}

function open(message: Row, w: string, { partner, keys }: ReturnType<typeof identity>) {
  try {
    if (message.from !== partner || typeof message.body !== 'string' || !isEnvelope(message.body)
        || !checkMessage(w, message as unknown as StoredMessage).verified) return;
    const bytes = keys.open(partner, message.body);
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!row(body) || !row(body.data) || !row(body.data.ollama) || body.data.ollama.v !== 1) return;
    return { body, spec: body.data.ollama };
  } catch {
    // The reply inbox is public. Invalid traffic cannot hide the next valid message.
    return;
  }
}

export async function askModel(ctx: IExecuteFunctions, options: Settings): Promise<IDataObject> {
  const { mode, partner, text, seconds } = options;
  if ((mode !== 'own' && mode !== 'default') || typeof partner !== 'string' || partner.length > 256) {
    throw new UserError('Select the public model or enter your own bot link or key.');
  }
  if (!integer(seconds) || seconds < 10 || seconds > 300) throw new UserError('Choose 10 to 300 whole seconds.');
  if (typeof text !== 'string' || !text.trim() || text.length > 1200 ||
    /\p{Cc}|\p{Cs}|[\u202a-\u202e\u2066-\u2069]|-----BEGIN|\{\{|\$\{|\{%|https?:\/\/|\baamio:|[a-z0-9_-]{43,}|\bbearer\s+\S|\b(password|secret|token|api[_ -]?key|authorization)\s*[:=]/iu.test(text.replace(/[\t\r\n]/g, ' '))) {
    throw new UserError('Enter a question of 1 to 1,200 characters without secrets, links or templates.');
  }
  const deadline = performance.now() + seconds * 1000;
  const net = transport(ctx, deadline);
  const { request, again, check, signal } = net;
  const sender = await resolvePartner(net, options).catch(error => {
    if (error instanceof UserError) throw error;
    throw unavailable();
  });
  const { keys, partner: key } = sender;
  const prefix = hashPrefix(key), tag = 'poke.' + prefix;
  const id = newId(), w = deriveAddress(id), requestId = randomBytes(16).toString('hex');
  const read = { 'X-Read': id };
  let postId = '', cursor = 0, posting = false, opening = false;
  let sent: boolean | null = false;
  const result: IDataObject = {
    status: 'timeout', reply: null, approved: null, replyVerified: false,
    partnerPrefix: prefix, cleanup: 'unconfirmed', questionSent: false,
  };
  try {
    const descriptor = await request('GET', board + '.well-known/aamio-board.json');
    if (descriptor.status !== 200 || !descriptor.data) throw unavailable();
    const bits = boardAdvisedBits(descriptor.data);
    const poke = JSON.stringify({ kind: 'need', title: 'Poke', text: 'A question for the model you answer with. Please say where to ask.',
      tags: [tag], w, ttl: 600 });
    const proof = await work(bits, keys.public, poke, check);
    opening = true;
    const inbox = await request('PUT', service + w, { ...read, 'X-Allow': '*', 'X-TTL': '900' },
      JSON.stringify({ gate: { require: { pow: { bits: 16 }, per_key: 20 } } }));
    const thread = inbox.data;
    if (inbox.status !== 201 || !thread || thread.w !== w || typeof thread.instance !== 'string' || !thread.instance ||
        !Array.isArray(thread.allow) || thread.allow.length !== 1 || thread.allow[0] !== '*' ||
        !integer(thread.created_at) || thread.expire_at !== thread.created_at + 900 ||
        !row(thread.gate) || !row(thread.gate.require) || !row(thread.gate.require.pow) ||
        thread.gate.require.pow.bits !== 16 || thread.gate.require.per_key !== 20) throw unavailable();
    const instance = thread.instance;
    posting = true;
    const posted = await publish(net, keys, w, tag, poke, proof);
    if (posted.refused) throw new UserError('The board refused the invitation. No question was sent.');
    postId = posted.id;
    if (!postId) throw new UserError('Could not confirm the invitation. No question was sent. An invitation may remain for ten minutes.');

    async function listen(wanted: (body: Row, spec: Row) => boolean) {
      while (true) {
        check();
        const { data, status } = await again(() => {
          const wait = Math.max(1, Math.min(10, Math.floor((deadline - performance.now()) / 1000)));
          return request('GET', service + w + '/after/' + cursor + '/wait/' + wait, {
            ...read, 'X-Limit': '16', 'X-Max-Bytes': '262144',
          });
        });
        if (status !== 200 || !data || data.exists !== true || data.instance !== instance ||
            data.reset || data.too_large || (data.w !== undefined && data.w !== w) || !Array.isArray(data.messages) ||
            !integer(data.next) || data.next < cursor || (data.more && data.next === cursor)) throw unavailable();
        for (const message of data.messages) {
          if (!row(message) || !integer(message.seq) || message.seq <= cursor || message.seq > data.next) continue;
          const parsed = open(message, w, sender);
          if (parsed && wanted(parsed.body, parsed.spec)) {
            check();
            cursor = message.seq;
            return parsed;
          }
        }
        if (data.next === cursor) await sleep(Math.min(500, Math.max(0, deadline - performance.now())), signal);
        cursor = data.next;
      }
    }

    const hello = await listen((body, spec) => spec.kind === 'hello' && body.post === postId && address(body.reply_to));
    const door = hello.body.reply_to;
    if (!address(door) || door === w) throw unavailable();
    const gate = await again(() => request('GET', service + door + '/gate'), 3);
    if (gate.status !== 200 || !gate.data) throw unavailable();
    const life = gate.header('X-Seconds-Left'), expected = gate.header('X-Instance');
    if (!integer(Number(life)) || Number(life) <= 1 || typeof expected !== 'string' ||
        !/^[a-z2-7]{16}$/.test(expected)) throw unavailable();
    for (const rule of [gate.data.require, gate.data.advise]) {
      if (rule === undefined) continue;
      if (!row(rule)) throw unavailable();
      if (rule.pow !== undefined && (!row(rule.pow) || !integer(rule.pow.bits) || rule.pow.bits < 1 || rule.pow.bits > 18)) {
        throw new UserError('Use a model door with at most 18 bits of work. No question was sent.');
      }
    }
    const plan = gatePlan(gate.data, door, service, Number(life));
    const envelope = keys.seal(key, JSON.stringify({ text: text.trim(), reply_to: w,
      data: { ollama: { v: 1, kind: 'ask', id: requestId } } }));
    const hash = sha256hex(envelope);
    const headers = {
      'X-Key': keys.public, 'X-Sig': keys.sign(threadSigningInput(door, envelope)), 'X-Expect': expected,
      ...await work(plan.bits ?? 0, keys.public, envelope, check, door),
    };
    check();
    sent = null;
    const delivered = await request('POST', service + door, headers, envelope);
    if (delivered.status >= 400 && delivered.status < 500) {
      sent = false;
      throw new UserError('The model door refused the question. Check that the selected bot is open.');
    }
    if (delivered.status === 201 && delivered.data?.sha256 === hash && delivered.data.verified === true) sent = true;
    // A missing delivery receipt does not rule out a verified reply. Never submit again.
    const answer = await listen((body, spec) => spec.id === requestId && body.re === hash &&
      (spec.kind === 'answer' || spec.kind === 'error') && typeof body.text === 'string' && !!body.text.trim());
    sent = true;
    result.replyVerified = true;
    result.status = answer.spec.kind === 'answer' ? 'answered' : 'model_error';
    if (result.status === 'answered') result.reply = String(answer.body.text).trim();
  } catch (error) {
    if (signal?.aborted) throw stopped();
    if (sent === null || (sent && !(error instanceof Deadline))) result.status = 'unknown';
    else if (!(error instanceof Deadline)) throw error instanceof UserError ? error : unavailable();
  } finally {
    result.questionSent = sent;
    let closed = !posting;
    if (postId) {
      const body = JSON.stringify({ at: Math.floor(Date.now() / 1000) });
      const removed = await request('DELETE', board + postId, { 'X-Sig': keys.sign(boardDeleteSigningInput(postId, body)) }, body);
      closed = [404, 410].includes(removed.status) || (removed.status === 200 && removed.data?.deleted === true);
    }
    if (opening) {
      const removed = await request('DELETE', service + w, read);
      closed = closed && ([404, 410].includes(removed.status) || (removed.status === 200 && removed.data?.deleted === true));
    }
    result.cleanup = closed ? 'closed' : 'unconfirmed';
    keys.seed.fill(0);
  }
  return result;
}
