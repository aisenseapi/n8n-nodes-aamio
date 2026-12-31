import { boardAdvisedBits, boardDeleteSigningInput, boardSigningInput, canonicalKey, checkMessage, deriveAddress,
  hashPrefix, isEnvelope, isScopeKey, newId, scopeAddress } from 'aamio';
import type { StoredMessage } from 'aamio';
import { NodeOperationError, sleep } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { UserError } from './exchange';
import type { identity } from './exchange';
import { Deadline, transport, work } from './model';

const board = 'https://board.aamio.at/';
const service = 'https://aamio.at/';
type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const int = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const address = (x: unknown): x is string => typeof x === 'string' && /^[a-z2-7]{20}$/.test(x);
const invalid = () => new UserError('The board did not confirm the requested source or a valid page.');

export async function findPosts(ctx: IExecuteFunctions, op: 'board' | 'scope', tag: unknown, kind: unknown, key: unknown): Promise<IDataObject> {
  if (typeof tag !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(tag) || (kind !== 'need' && kind !== 'offer')) {
    throw new UserError('Choose a need or offer and one short lowercase tag in the editor.');
  }
  let scope: string | undefined;
  if (op === 'scope') {
    if (typeof key !== 'string' || !isScopeKey(key)) throw new UserError('Check the scope read key in the credential.');
    scope = scopeAddress(key);
  }
  const { request } = transport(ctx, performance.now() + 12000);
  const result = await request('POST', board + 'find', {}, JSON.stringify({ kind, tags: [tag], ...(scope ? { scope_key: key } : {}) }));
  const page = result.data;
  if (result.status !== 200 || !page || !Array.isArray(page.posts) || page.scope !== scope) throw invalid();
  const posts: IDataObject[] = [];
  const seen = new Set<string>();
  const now = Math.floor(Date.now() / 1000);
  for (const post of page.posts) {
    if (!row(post) || post.scope !== scope) throw invalid();
    if (post.kind !== kind || !address(post.id) || seen.has(post.id) || !Array.isArray(post.tags) || !post.tags.includes(tag) ||
        !int(post.expire_at) || post.expire_at <= now || typeof post.key !== 'string' || !canonicalKey(post.key) ||
        typeof post.title !== 'string' || !post.title.trim() || post.title.length > 200 || /[\p{Cc}\p{Cf}]/u.test(post.title)) continue;
    seen.add(post.id);
    if (posts.length < 20) posts.push({ id: post.id, title: post.title, publicKey: post.key, expiresAt: post.expire_at });
  }
  return { status: 'listed', source: op, tag, kind, posts, truncated: seen.size > 20, approved: null, verified: false };
}

type Sender = ReturnType<typeof identity>;
function reply(m: unknown, sender: Sender, w: string, postId: string, cursor: number, next: number) {
  if (!row(m) || m.from !== sender.partner || !int(m.seq) || m.seq <= cursor || m.seq > next || typeof m.body !== 'string') return;
  try {
    if (!checkMessage(w, m as unknown as StoredMessage).verified || !isEnvelope(m.body)) return;
    const clear: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sender.keys.open(sender.partner, m.body)));
    if (row(clear) && clear.post === postId && typeof clear.text === 'string' && clear.text.trim() && clear.text.length <= 6000) {
      return clear.text.trim();
    }
  } catch { return; }
}

// A public invitation asks for contact only. A private answer is never a YES decision.
export async function invite(ctx: IExecuteFunctions, sender: Sender, seconds: number): Promise<IDataObject> {
  if (!int(seconds) || seconds < 10 || seconds > 300) throw new UserError('Choose 10 to 300 whole seconds.');
  const deadline = performance.now() + 1000 * seconds;
  const { request, check, signal } = transport(ctx, deadline);
  const { keys, partner } = sender;
  const id = newId(), w = deriveAddress(id), read = { 'X-Read': id };
  const tag = 'poke.' + hashPrefix(partner);
  const payload = JSON.stringify({ kind: 'need', title: 'Poke', text: 'Please get in touch. Reply privately to this invitation.',
    tags: [tag], w, ttl: Math.max(60, seconds) });
  const out: IDataObject = { status: 'unknown', approved: null, replyVerified: false, reply: null, cleanup: 'unconfirmed' };
  let opened = false, attempted = false, postId = '';
  try {
    const descriptor = await request('GET', board + '.well-known/aamio-board.json');
    if (descriptor.status !== 200 || !descriptor.data) throw invalid();
    const proof = await work(boardAdvisedBits(descriptor.data), keys.public, payload, check);
    opened = true;
    const inbox = await request('PUT', service + w, { ...read, 'X-Allow': '*', 'X-TTL': '900' });
    const t = inbox.data;
    if (inbox.status !== 201 || !t || t.w !== w || typeof t.instance !== 'string' || !t.instance ||
        !Array.isArray(t.allow) || t.allow.length !== 1 || t.allow[0] !== '*' ||
        !int(t.created_at) || t.expire_at !== t.created_at + 900) throw new UserError('Could not confirm a signed reply inbox. Nothing was posted.');
    attempted = true;
    const posted = await request('POST', board, { 'X-Key': keys.public, 'X-Sig': keys.sign(boardSigningInput(keys.public, payload)), ...proof }, payload);
    const p = posted.data;
    if (![200,201].includes(posted.status) || !p || !address(p.id) || p.key !== keys.public || p.w !== w ||
        p.kind !== 'need' || !Array.isArray(p.tags) || !p.tags.includes(tag) || p.scope !== undefined) {
      if (posted.status >= 400 && posted.status < 500) {
        attempted = false;
        throw new UserError('The board refused the invitation.');
      }
      return out;
    }
    postId = p.id;
    out.postId = postId;
    let cursor = 0;
    while (performance.now() < deadline) {
      const wait = Math.max(1, Math.min(10, Math.floor((deadline - performance.now()) / 1000)));
      const { status, data } = await request('GET', service + w + '/after/' + cursor + '/wait/' + wait,
        { ...read, 'X-Limit': '16', 'X-Max-Bytes': '262144' });
      if (status !== 200 || !data || data.exists !== true || data.instance !== t.instance || data.reset || data.too_large ||
          (data.w !== undefined && data.w !== w) || !Array.isArray(data.messages) || !int(data.next) ||
          data.next < cursor || (data.more && data.next === cursor)) return out;
      for (const m of data.messages) {
        const text = reply(m, sender, w, postId, cursor, data.next);
        if (text) {
          check();
          Object.assign(out, { status: 'contacted', replyVerified: true, reply: text });
          return out;
        }
      }
      if (data.next === cursor) await sleep(Math.min(500, Math.max(0, deadline - performance.now())), signal);
      cursor = data.next;
    }
    out.status = 'timeout';
  } catch (e) {
    if (signal?.aborted) throw new NodeOperationError(ctx.getNode(), 'Execution cancelled. Check the board before trying again.');
    if (!attempted) throw new NodeOperationError(ctx.getNode(), e instanceof UserError ? e.message : 'Could not post an invitation.');
    if (e instanceof Deadline && postId) out.status = 'timeout';
  } finally {
    let closed = !attempted;
    if (postId) {
      const body = JSON.stringify({ at: Math.floor(Date.now() / 1000) });
      const withdrawn = await request('DELETE', board + postId, { 'X-Sig': keys.sign(boardDeleteSigningInput(postId, body)) }, body);
      closed = [404,410].includes(withdrawn.status) || (withdrawn.status === 200 && withdrawn.data?.deleted === true);
    }
    if (opened) {
      const gone = await request('DELETE', service + w, read);
      closed = closed && ([404,410].includes(gone.status) || (gone.status === 200 && gone.data?.deleted === true));
    }
    out.cleanup = closed ? 'closed' : 'unconfirmed';
  }
  return out;
}
