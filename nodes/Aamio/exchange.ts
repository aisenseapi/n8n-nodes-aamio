import { createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { Keys, b64url, canonicalKey, checkMessage, curvePublic, deriveAddress, hashPrefix,
  isEnvelope, keyHash, newId, sha256hex, threadSigningInput } from 'aamio';
import type { StoredMessage } from 'aamio';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { NodeOperationError, sleep } from 'n8n-workflow';

export class UserError extends Error {}
// A read that failed for now: no answer, too many requests, a server error or a page that is not JSON.
class Passing extends UserError {}

function usableRecipient(key: string) {
  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'X25519', x: b64url(curvePublic(key)) }, format: 'jwk',
    });
    diffieHellman({ publicKey, privateKey: generateKeyPairSync('x25519').privateKey }).fill(0);
    return true;
  } catch {
    return false;
  }
}

export function identity(seed: unknown, partner: unknown, byCode = false) {
  if (typeof seed !== 'string' || !/^[0-9a-f]{64}$/i.test(seed)) {
    throw new UserError('Enter a dedicated 64-character hexadecimal sender seed in the credential.');
  }
  if (typeof partner !== 'string' || !canonicalKey(partner)) {
    throw new UserError('Check all 43 characters of the recipient public key.');
  }
  const keys = Keys.fromSeedHex(seed);
  if (keys.public === partner) throw new UserError('Choose a recipient other than the workflow sender.');
  // Reject unusable key agreement inputs with the platform provider before encrypting.
  if (!usableRecipient(partner)) {
    throw new UserError('This recipient key cannot receive encrypted messages. Check the key with your contact.');
  }
  return { keys, partner, byCode };
}

type Identity = ReturnType<typeof identity>;
type Question = { kind: 'text' | 'decision'; seconds: number };
export type Options = { address: string; text: string; question?: Question };
type Row = Record<string, unknown>;
const replyGrace = 60;
const address = (v: unknown): v is string => typeof v === 'string' && /^[a-z2-7]{20}$/.test(v);
const row = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const cancelled = () => new UserError('Execution cancelled. Check the conversation before running again.');
const replyGone = () => new UserError('The reply inbox changed or expired. No answer was accepted.');
// With a code, the contact is found whenever aamio is open. Only a saved address can be out of date.
const noOpenInbox = (byCode: boolean, supplied: string) => new UserError(
  !byCode ? 'No open inbox. Ask your contact for a fresh write address or enable “Let others find me by key” in aamio.'
    : supplied ? 'This write address is closed. Leave Write Address blank, open aamio, then try again.'
      : 'Open aamio, then try again.');
const uncertain = () => new UserError('Delivery could not be confirmed. Check with your contact before sending again.');
const unreachable = () => new Passing('Could not reach aamio.at. Check the network and the node timeout.');

// Only allow requests to the service. Never include request options, raw server
// messages, private headers or exceptions in errors that n8n may save.
function network(ctx: IExecuteFunctions, noRoute: () => UserError, signal?: AbortSignal) {
  return async (method: 'PUT' | 'GET' | 'POST' | 'DELETE', path: string, opts: {
    headers?: Record<string, string>; body?: string; timeout?: number;
  } = {}) => {
    const cleanup = method === 'DELETE';
    const sending = method === 'POST' && path !== 'p/lookup';
    if (!cleanup && signal?.aborted) throw cancelled();
    const request: IHttpRequestOptions = {
      url: 'https://aamio.at/' + path, method,
      headers: { Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...opts.headers },
      ...(opts.body ? { body: opts.body } : {}),
      encoding: 'text', returnFullResponse: true, ignoreHttpStatusErrors: true,
      disableFollowRedirect: true, maxRedirects: 0, maxResponseBodyBytes: 512 * 1024,
      timeout: opts.timeout ?? (cleanup ? 5000 : 12000), abortSignal: cleanup ? undefined : signal,
    };
    let res;
    try { res = await ctx.helpers.httpRequest(request); }
    catch {
      if (!cleanup && signal?.aborted) throw cancelled();
      if (sending) throw uncertain();
      throw unreachable();
    }
    const status = res?.statusCode;
    if (status === 429) throw new Passing('Too many requests to aamio.at. Wait a minute before trying again.');
    if (status === 403) throw new UserError('Inbox access denied. Confirm the sender key with the recipient.');
    if (status === 412 && sending) throw new UserError('The recipient inbox changed. No message was stored. Check the contact before sending again.');
    // Only requests to the workflow's own reply inbox carry its read key.
    if (status === 404 || status === 410) throw opts.headers?.['X-Read'] ? replyGone() : noRoute();
    if (status === 428) throw new UserError('This inbox requires extra proof. Ask for a standard aamio inbox.');
    if (status !== 200 && status !== 201) {
      if (sending) throw uncertain();
      const message = 'Unexpected response from aamio.at. Check the inbox and try again later.';
      throw status >= 500 ? new Passing(message) : new UserError(message);
    }
    let data: unknown = res.body;
    try { if (typeof data === 'string') data = JSON.parse(data); } catch { data = null; }
    if (!row(data) || data.error || data.isError) {
      throw sending ? uncertain() : new Passing('Invalid response from aamio.at.');
    }
    const remaining = res.headers?.['x-seconds-left'] ?? res.headers?.['X-Seconds-Left'];
    const instance: unknown = res.headers?.['x-instance'] ?? res.headers?.['X-Instance'];
    return { data, instance, secondsLeft: remaining === undefined ? undefined : Number(remaining) };
  };
}
type Request = ReturnType<typeof network>;

async function destination(request: Request, noRoute: () => UserError, partner: string, supplied: string) {
  let w = supplied;
  if (!w) {
    const { data } = await request('POST', 'p/lookup', {
      body: JSON.stringify({ prefixes: [hashPrefix(partner)] }),
    });
    // Lookup returns live entries on service time. Check the selected inbox at its gate below.
    const matches = Array.isArray(data.matches) ? data.matches.filter((r: unknown) =>
      row(r) && r.key === partner && r.hash === keyHash(partner) && integer(r.expire_at)
      && r.expire_at > 0 && address(r.w)) : [];
    if (matches.length !== 1) throw noRoute();
    w = matches[0].w;
  }
  // A POST to a missing inbox can open a new one. Reject stale addresses first.
  const gate = await request('GET', w + '/gate');
  if (!integer(gate.secondsLeft) || gate.secondsLeft <= 1 ||
      typeof gate.instance !== 'string' || !/^[a-z2-7]{16}$/.test(gate.instance)) throw noRoute();
  // Advice never keeps a message out, so only a required condition does. Stop at anything newer than this node.
  const { require: required = {}, advise = {}, ...unknown } = gate.data;
  if (!row(required) || !row(advise) || Object.keys(required).length || Object.keys(unknown).length) {
    throw new UserError('Use a regular inbox without extra delivery conditions.');
  }
  return { w, instance: gate.instance };
}

async function deliver(request: Request, sender: Identity, { w, instance }: { w: string; instance: string }, payload: Row) {
  const body = sender.keys.seal(sender.partner, JSON.stringify({ ...payload, app: 'n8n', from: hashPrefix(sender.keys.public) }));
  const hash = sha256hex(body);
  const { data } = await request('POST', w, { body, headers: {
    'X-Key': sender.keys.public, 'X-Sig': sender.keys.sign(threadSigningInput(w, body)), 'X-Expect': instance,
  } });
  if (data.sha256 !== hash || data.verified !== true || data.sealed === false ||
      (data.w !== undefined && data.w !== w)) throw uncertain();
  return hash;
}

function answer(message: StoredMessage, sender: Identity, w: string, tag: string, kind: Question['kind']) {
  if (message.from !== sender.partner || typeof message.body !== 'string' ||
      !checkMessage(w, message).verified || !isEnvelope(message.body)) return;
  const clear = new TextDecoder('utf-8', { fatal: true }).decode(sender.keys.open(sender.partner, message.body));
  const body: unknown = JSON.parse(clear);
  if (!row(body) || typeof body.text !== 'string') return;
  const text = body.text.trim();
  if (!text.toUpperCase().startsWith(tag + ' ')) return;
  const value = text.slice(tag.length + 1).trim();
  if (!value || (kind === 'decision' && !/^(yes|no)$/i.test(value))) return;
  return { reply: value, approved: kind === 'decision' ? value.toLowerCase() === 'yes' : null };
}

async function listen(ctx: IExecuteFunctions, request: Request, sender: Identity, id: string, instance: string,
    question: Question, tag: string, deadline: number, expiresAt: number, signal?: AbortSignal) {
  const w = deriveAddress(id);
  let cursor = 0, ignored = 0;
  let failed: Passing | undefined;
  // The question is out and can be answered while a read fails, so only the end of the wait gives up.
  const ended = () => {
    if (failed) throw failed;
    return { status: 'timeout', reply: null, approved: null, replyVerified: false, ignored };
  };
  const pause = (ms: number) => sleep(Math.min(ms, Math.max(0, deadline - performance.now())), signal)
    .catch(() => { throw cancelled(); });
  while (performance.now() < deadline) {
    const left = Math.ceil(deadline - performance.now());
    const seconds = Math.min(25, Math.ceil(left / 1000));
    if (seconds < 1) return ended();
    let page;
    try {
      page = (await request('GET', w + '/after/' + cursor + '/wait/' + seconds, {
        headers: { 'X-Read': id, 'X-Limit': '16', 'X-Max-Bytes': '262144' },
        timeout: Math.min(left + 1000, seconds * 1000 + 5000),
      })).data;
      failed = undefined;
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (performance.now() >= deadline) return ended();
      if (!(error instanceof Passing)) {
        throw new NodeOperationError(ctx.getNode(), error instanceof UserError ? error.message : 'Reading the reply failed.');
      }
      failed = error;
      await pause(2000);
      continue;
    }
    if (signal?.aborted) throw cancelled();
    if (performance.now() >= deadline) return ended();
    const next = page.next;
    if (page.exists !== true || page.instance !== instance || page.reset || page.too_large ||
        (page.w !== undefined && page.w !== w) || !Array.isArray(page.messages) ||
        !integer(next) || next < cursor || (page.more && next === cursor)) {
      throw replyGone();
    }
    for (const message of page.messages) {
      if (!row(message) || !integer(message.seq) || message.seq <= cursor || message.seq > next) continue;
      try {
        const parsed = answer(message as unknown as StoredMessage, sender, w, tag, question.kind);
        if (parsed && integer(message.at)) {
          // The service timestamps replies, including any that arrive in the cleanup grace period.
          if (message.at >= expiresAt || performance.now() >= deadline) return ended();
          return { status: 'answered', ...parsed, replyVerified: true, ignored };
        }
      } catch {
        // A malformed or undecryptable message must never approve, or hide the next valid reply.
      }
      ignored++;
    }
    if (next === cursor) {
      // Keep early empty long-poll responses from producing a tight loop.
      await pause(500);
    }
    cursor = next;
  }
  return ended();
}

// Practice asks here too, so an example never hides a setting that would stop a real run.
export function checkSettings({ text, address: supplied, question }: Options) {
  if (!text.trim() || text.length > 5600) throw new UserError('Enter between 1 and 5,600 characters.');
  if (question && (!integer(question.seconds) || question.seconds < 10 || question.seconds > 300 ||
      !['decision', 'text'].includes(question.kind))) {
    throw new UserError('Choose a reply type and a whole number of seconds from 10 to 300.');
  }
  if (supplied && !address(supplied)) {
    throw new UserError('Use only the 20-character write address. Leave it blank for automatic lookup.');
  }
}

export async function exchange(ctx: IExecuteFunctions, sender: Identity, options: Options): Promise<IDataObject> {
  checkSettings(options);
  const { text, question } = options;
  const signal = ctx.getExecutionCancelSignal();
  const noRoute = () => noOpenInbox(sender.byCode, options.address);
  const request = network(ctx, noRoute, signal);
  const target = await destination(request, noRoute, sender.partner, options.address);
  if (!question) {
    const messageHash = await deliver(request, sender, target, { text });
    return { status: 'sent', messageHash };
  }

  const id = newId(), w = deriveAddress(id);
  const tag = w.slice(0, 6).toUpperCase();
  const result: IDataObject = {};
  let sent = false;
  try {
    const ttl = question.seconds + replyGrace;
    const { data, secondsLeft = ttl } = await request('PUT', w, { headers: {
      'X-Read': id, 'X-TTL': String(ttl), 'X-Allow': sender.partner,
    } });
    if ((data.w !== undefined && data.w !== w) || typeof data.instance !== 'string' || !data.instance ||
        !integer(data.expire_at) || data.expire_at <= ttl ||
        (data.created_at !== undefined && data.created_at !== data.expire_at - ttl) ||
        (data.ttl !== undefined && data.ttl !== ttl) ||
        !integer(secondsLeft) || secondsLeft <= replyGrace || secondsLeft > ttl ||
        !Array.isArray(data.allow) || data.allow.length !== 1 || data.allow[0] !== sender.partner) {
      throw new UserError('Could not confirm the private reply inbox. No question was sent.');
    }
    // Use the service clock on the wire and elapsed time for the local wait, including delivery.
    const expiresAt = data.expire_at - replyGrace;
    const deadline = performance.now() + (secondsLeft - replyGrace) * 1000;
    const hint = question.kind === 'decision' ? 'Reply ' + tag + ' YES or ' + tag + ' NO'
      : 'Start your reply with ' + tag + ' followed by a space and your answer';
    result.messageHash = await deliver(request, sender, target, {
      text: text.trim() + '\n\n' + hint + ' within ' + question.seconds + ' seconds.',
      reply_to: w, reply_to_expires_at: expiresAt,
    });
    sent = true;
    Object.assign(result, await listen(ctx, request, sender, id, data.instance, question, tag, deadline, expiresAt, signal));
  } catch (error) {
    const why = error instanceof UserError || error instanceof NodeOperationError ? error.message : 'Could not complete the exchange.';
    throw new NodeOperationError(ctx.getNode(), (sent ? 'Question sent. ' : '') + why);
  } finally {
    result.cleanup = 'unconfirmed';
    try {
      const { data } = await request('DELETE', w, { headers: { 'X-Read': id } });
      if (data.deleted === true) result.cleanup = 'closed';
    } catch {
      // No retry of a successful question. The reply inbox has a bounded lifetime.
    }
  }
  return result;
}
