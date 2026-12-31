import type { IExecuteFunctions } from 'n8n-workflow';
import { connection } from './code';
import { plan } from './channel.cjs';

const safe = { canSend: false, sent: false, replyVerified: false, approved: null } as const;

function exercise() {
  return {
    ...safe, status: 'practice', next: 'clarify', channel: null, reason: 'practice',
    examples: [
      { simulated: 'yes', meaning: 'A verified, timely yes would allow the agreed step.' },
      { simulated: 'no', meaning: 'A verified no would decline the request.' },
      { simulated: 'timeout', meaning: 'The deadline would pass without a verified decision.' },
    ],
  };
}

// These are literal owner settings for one bounded workflow. No input items,
// expressions, model arguments or incoming messages can supply authorization.
export async function decide(ctx: IExecuteFunctions, i: number) {
  const p = ctx.getNode().parameters;
  if (p.operation === 'practice') return exercise();
  const state = p.operation === 'preview' ? {
    kind: p.kind, selected: p.selected, enabled: p.enabled,
    contactVerified: p.contactVerified, allowedToSuggest: p.allowedToSuggest,
    teamAvailable: p.teamAvailable, preferPrivate: p.preferPrivate,
  } : {};
  // Check explicit routes first. A local or Teamchat choice needs no credential access.
  let result = plan({ ...state, configured: true });
  if (result.next === 'preview' || result.reason === 'choose-channel') {
    try {
      const credentials = await ctx.getCredentials('aamioApi', i);
      const identity = connection(credentials);
      if (identity === 'practice') return exercise();
    } catch {
      // No credential details or raw exceptions in the tool output.
      result = plan({ ...state, configured: false });
    }
  }
  return { ...safe, ...result, status: 'suggestion' };
}
