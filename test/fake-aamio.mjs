// Offline subset of the aamio JavaScript client's MIT test service, AI SENSE AS.
// The only routes here are temporary inboxes and contact discovery.
import { randomBytes } from 'node:crypto';
import { deriveAddress, isEnvelope, keyHash, presenceSigningInput, sha256hex, threadSigningInput, verify } from 'aamio';

export function publicBytes(m) {
  let type = "text";
  try {
    JSON.parse(m.body);
    type = "json";
  } catch {
    type = "text";
  }
  const row = { seq: m.seq, at: m.at, type, body: m.body, sha256: m.sha256, from: m.from ?? null, sig: m.sig ?? null, verified: m.from != null, sealed: Boolean(m.sealed) };
  return Buffer.byteLength(JSON.stringify(row), "utf8");
}

export class FakeAamio {
  constructor({now}) {
    this.time = now;
    this.threads = new Map();
    this.presence = new Map();
    this.gates = new Map();
    this.hosted = new Set();
    this.failures = [];
    this.openFailures = [];
    this.closeFailures = [];
    this.budgets = [];
    this.fetch = (url, init = {}) => this.answer(new URL(url), init);
  }

  failNext(what) {
    this.failures.push(what);
  }

  reply(status, body, headers = {}) {
    return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  }

  header(init, name) {
    const headers = init.headers || {};
    const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
    return found === undefined ? undefined : String(headers[found]);
  }

  thread(w, { id = null, ttl = 600, allow = [] } = {}) {
    // Each thread an instance of its own, as the service gives it (aamio_thread_instance), unless the test service
    // plays one from before instances.
    const instance = this.noInstance ? undefined : Array.from(randomBytes(16),x=>"abcdefghijklmnopqrstuvwxyz234567"[x%32]).join("");
    const thread = { id, w, expire_at: this.time + ttl, allow, created_at: this.time, messages: [], instance };
    this.threads.set(w, thread);
    return thread;
  }

  async answer(url, init) {
    const method = init.method || "GET";
    const body = typeof init.body === "string" ? init.body : "";
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "p") return this.presenceAnswer(method, parts, body, init);
    const w = parts[0];
    if (method === "PUT" && parts.length === 1) {
      const opening = this.openFailures.shift();
      if (opening === "network") throw new TypeError("fetch failed");
      if (opening && opening !== "lost") return this.reply(opening, { error: `the test asked for ${opening}` });
      const id = this.header(init, "X-Read");
      if (!id || deriveAddress(id) !== w) return this.reply(400, { error: "X-Read does not derive this address", fix: "Make w from the read key." });
      const allow = (this.header(init, "X-Allow") || "").split(",").map((key) => key.trim()).filter(Boolean);
      const thread = this.thread(w, { id, ttl: Number(this.header(init, "X-TTL") || 600), allow: allow.includes("*") ? ["*"] : allow });
      // The conditions for whoever writes, in the body of the same request, set once.
      const asked = body ? JSON.parse(body) : {};
      if (asked.gate !== undefined) {
        if (this.refuseGate) return this.threads.delete(w) && this.reply(400, { error: "the gate asks for what this service does not take", fix: "See the board descriptor for what a gate may hold." });
        thread.gate = asked.gate;
      }
      if (opening === "lost") throw new TypeError("fetch failed");
      return this.reply(201, { w, created_at: thread.created_at, expire_at: thread.expire_at, ttl: thread.expire_at - thread.created_at, allow: thread.allow, instance: thread.instance, ...(thread.gate ? { gate: thread.gate } : {}) });
    }
    // The gate of the thread that is there, or of a test's choosing for an address, as the service serves it.
    if (method === "GET" && parts[1] === "gate") {
      const t = this.threads.get(w);
      if (!t) return this.reply(404,{error:"closed"});
      return this.reply(200, this.gates.get(w) ?? t.gate ?? {}, {
        ...(this.hosted.has(w) ? { "X-Opened-Via": "hosted" } : {}),
        ...(t.instance ? { "X-Instance": t.instance } : {}),
        "X-Seconds-Left": String(Math.max(0,t.expire_at-this.time)),
      });
    }
    if (method === "DELETE" && parts.length === 1) {
      // Closed by its owner: gone for everyone holding its address. A test can have the service not answer, or refuse.
      const closing = this.closeFailures.shift();
      if (closing === "network") throw new TypeError("fetch failed");
      if (closing) return this.reply(closing, { error: `the test asked for ${closing}`, fix: "none" });
      const thread = this.threads.get(w);
      if (!thread) return this.reply(404, { error: "no thread at this address", fix: "It expired, or was closed before." });
      if (thread.id !== null && this.header(init, "X-Read") !== thread.id) return this.reply(403, { error: "wrong read key", fix: "Close with the key the thread was opened with." });
      this.threads.delete(w);
      return this.reply(200, { deleted: true });
    }
    if (method === "POST" && parts.length === 1) {
      const expected = this.header(init,"X-Expect");
      if (expected && (!this.threads.has(w) || (expected!=="open" && expected!==this.threads.get(w).instance))) {
        return this.reply(412,{error:"inbox changed"});
      }
      const failure = this.failures.shift();
      if (failure === "network") throw new TypeError("fetch failed");
      if (failure && failure !== "lost") return this.reply(failure, { error: `the test asked for ${failure}`, fix: "none" });
      const thread = this.threads.get(w) ?? this.thread(w);
      const key = this.header(init, "X-Key");
      const sig = this.header(init, "X-Sig");
      const verified = Boolean(key && sig && verify(key, threadSigningInput(w, body), sig));
      if (key && !verified) return this.reply(400, { error: "X-Sig does not verify", fix: "Sign the exact bytes you send." });
      if (thread.allow.length && !(verified && (thread.allow.includes("*") || thread.allow.includes(key)))) {
        return this.reply(403, { error: "this inbox takes writes from listed keys only", fix: "Ask its owner to add your key." });
      }
      const message = { seq: thread.messages.length + 1, at: this.time, body, sha256: sha256hex(body), from: verified ? key : null, verified, sealed: isEnvelope(body) };
      if (verified) message.sig = sig;
      thread.messages.push(message);
      if (failure === "lost") throw new TypeError("fetch failed");
      return this.reply(201, { seq: message.seq, at: message.at, sha256: message.sha256, expire_at: thread.expire_at, verified,
        ...(this.hosted.has(w) ? { opened_via: "hosted", opened_via_note: "This inbox was opened through the hosted endpoint, which holds no key for whoever opened it." } : {}) });
    }
    if (method === "GET") {
      const thread = this.threads.get(w);
      let after = parts[1] === "after" ? Number(parts[2]) : 0;
      // A cursor sent to an address with no thread, or past the last message of the one there, is from an earlier
      // thread at this address: the service says reset, and reads from the start (func_aamio_thread.php).
      if (!thread) return this.reply(200, { exists: false, messages: [], next: 0, ...(after > 0 ? { reset: { after, newest: 0, what: "The cursor sent was for a thread that is not here now, so next is 0: a thread that opens here starts again at one." } } : {}) });
      if (thread.id !== null && this.header(init, "X-Read") !== thread.id) return this.reply(403, { error: "wrong read key", fix: "Read with the key the thread was opened with." });
      let reset = null;
      if (after > thread.messages.length) {
        reset = { after, newest: thread.messages.length, what: `after ${after} is past the last message this thread holds, ${thread.messages.length}, so the cursor is from an earlier thread at this address. This answer reads from the start, and next is the cursor to keep.` };
        after = 0;
      }
      const limit = this.ignoreLimit ? 0 : Number(this.header(init, "X-Limit") || 0);
      const asked = this.header(init, "X-Max-Bytes");
      // Checked as the service checks it (blocks/api-thread.php): one to eight digits, at least 512.
      if (!this.ignoreBudget && asked !== undefined && (!/^[0-9]{1,8}$/.test(asked) || Number(asked) < 512)) {
        return this.reply(400, { error: "Bad X-Max-Bytes", fix: "a whole number of bytes, at least 512." });
      }
      this.budgets.push(asked === undefined ? null : Number(asked));
      const budget = this.ignoreBudget || asked === undefined ? null : Number(asked);
      let messages = thread.messages.filter((m) => m.seq > after);
      // More than the count asked for is said with more, as the service says it (func_aamio_thread.php).
      let more = false;
      if (limit && messages.length > limit) {
        messages = messages.slice(0, limit);
        more = true;
      }
      // Whole messages only, as the service answers a byte budget: what does not fit stays, said with more, and a
      // first message larger than the whole budget is named in too_large with the cursor where it was.
      let tooLarge = null;
      if (budget !== null) {
        const kept = [];
        let used = 0;
        for (const m of messages) {
          const size = publicBytes(m);
          if (used + size > budget) {
            if (!kept.length) tooLarge = { seq: m.seq, bytes: size, fix: "Read with a bigger budget, or pass its seq as after to go past it." };
            more = true;
            break;
          }
          kept.push(m);
          used += size;
        }
        messages = kept;
      }
      const next = messages.length ? messages[messages.length - 1].seq : after;
      const answer = { exists: true, created_at: thread.created_at, expire_at: thread.expire_at, instance: thread.instance, messages: messages.map((m) => ({ ...m })), next };
      if (more) answer.more = true;
      if (tooLarge) answer.too_large = tooLarge;
      if (reset) answer.reset = reset;
      return this.reply(200, answer);
    }
    return this.reply(404, { error: "not in the fake", fix: "none" });
  }

  presenceAnswer(method, parts, body, init) {
    if (method === "PUT" && parts.length === 2) {
      const key = parts[1];
      if (!verify(key, presenceSigningInput(key, body), this.header(init, "X-Sig") || "")) return this.reply(400, { error: "X-Sig does not verify", fix: "Sign the body." });
      const record = JSON.parse(body);
      this.presence.set(key, { key, hash: keyHash(key), w: record.w, tags: record.tags, expire_at: this.time + record.ttl });
      return this.reply(200, { ok: true });
    }
    if (method === "POST" && (parts[1] === "lookup" || parts[1] === "watch")) {
      const { prefixes } = JSON.parse(body);
      const matches = [...this.presence.values()].filter((r) => r.expire_at > this.time && prefixes.some((p) => r.hash.startsWith(p)));
      return this.reply(200, { matches: this.reverseLookup ? matches.reverse() : matches });
    }
    return this.reply(404, { error: "not in the fake", fix: "none" });
  }
}
