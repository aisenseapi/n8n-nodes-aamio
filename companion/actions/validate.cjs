'use strict';

// A standalone function so the same boundary can run inside a self-hosted n8n Code node.
// Input is an authenticated response, never a conversation/message payload.
function project(request, result) {
  const object = a => !!a && typeof a === 'object' && !Array.isArray(a);
  const fields = (a, keys) => object(a) && Object.keys(a).sort().join(',') === keys.split(' ').sort().join(',');
  const valid = (s, re) => typeof s === 'string' && !/[\r\n]/.test(s) && re.test(s);
  const alias = s => valid(s,/^[a-z][a-z0-9-]{0,47}$/);
  const reject = status => ({usable:false, approved:null, status});
  const op = request.action;
  if (!object(result) || result.action !== op) return reject('invalid');
  if (result.ok !== true) return reject(result.ok === false && ['timeout','model_error','unknown','busy',
    'refused','not_permitted','slot_conflict','destination_occupied','declined','channel_ended',
    'partner_unavailable','channel_unavailable','error','invalid_request'].includes(result.status) ? result.status : 'invalid');
  const output = {usable:true, status:result.status, approved:null};
  const base='action ok status ';
  switch(op) {
    case 'send':
    case 'receive': {
      const extended=Object.hasOwn(request,'mode');
      const {mode,route,cleanup}=result;
      if (!fields(request,extended?'action slot mode':'action slot') ||
        !fields(result,base+'slot replayed'+(extended?' mode route cleanup':'')) ||
        !alias(request.slot) || result.slot !== request.slot ||
        result.status !== (op === 'send' ? 'peer_saved' : 'saved_local')) break;
      if (extended) {
        if (!['auto','custom'].includes(request.mode) || mode!==request.mode) break;
        if (route==='direct') {
          if (cleanup!=='none') break;
        } else {
          if (mode==='auto' ? route!=='aisense' : !['custom','webdav','folder'].includes(route)) break;
          if (op==='receive' ? cleanup!=='sender' : ['webdav','folder'].includes(route)
            ? cleanup!=='manual' : !['deleted','unconfirmed'].includes(cleanup)) break;
        }
      }
      if (result.replayed === true) return reject('replayed');
      if (result.replayed === false) return {...output, slot:result.slot,...(extended?{mode,route,cleanup}:{})};
      break;
    }
    case 'model':
    case 'poke':
      if (result.replyVerified !== true || result.approved !== null) break;
      if (op === 'poke' && request.allow_public === true && alias(request.contact) &&
        fields(result,base+'replyVerified approved') && result.status === 'contacted') return output;
      if (op === 'model' && alias(request.bot) && request.allow_question === true &&
        fields(result,base+'replyVerified approved reply') && result.status === 'answered' &&
        typeof result.reply === 'string' && result.reply.trim() && result.reply.length <= 8192) {
        return {...output, reply:result.reply};
      }
      break;
    case 'scope':
    case 'board': {
      if (!fields(result,base+'posts') || result.status !== 'found' || !Array.isArray(result.posts) || result.posts.length > 20) break;
      const ids = new Set();
      for (const p of result.posts) {
        if (!fields(p,'id title key expires') || !valid(p.id,/^[a-z2-7]{20}$/) || ids.has(p.id) ||
          !valid(p.key,/^[a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048]$/) || !Number.isSafeInteger(p.expires) ||
          p.expires <= Date.now()/1000 || typeof p.title !== 'string' || !p.title.trim() ||
          p.title.length > 200 || /[\p{Cc}\p{Cf}]/u.test(p.title)) return reject('invalid');
        ids.add(p.id);
      }
      return {...output, posts:result.posts};
    }
    case 'next': {
      if (result.status === 'empty') return reject('empty');
      const e=result.event;
      if (!fields(result,base+'event') || result.status !== 'event' ||
        !fields(e,'kind version event_id verified sender_prefix') || e.version !== 1 ||
        !valid(e.event_id,/^[a-f0-9]{64}$/) || !valid(e.sender_prefix,/^[a-f0-9]{8}$/) ||
        !['message','poke'].includes(e.kind) || e.verified !== (e.kind === 'message')) break;
      return {...output, event:e};
    }
  }
  return reject('invalid');
}

module.exports = { project };
