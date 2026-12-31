'use strict';

// Supply trusted host settings, never fields taken from the model or incoming messages.
// This function cannot authorize a send. Recheck fresh state before any later action.
function plan(state) {
  const result = (next, channel, reason) => ({ next, channel, canSend: false, reason });
  const ask = reason => result('clarify', null, reason);
  const other = channel => result('other', channel, 'different-route');
  if (!state || typeof state !== 'object' || Array.isArray(state)) return ask('incomplete');
  const { kind, selected } = state;
  if (!['local', 'group', 'direct-decision', 'other'].includes(kind) ||
      !['auto', 'aamio', 'teamchat', 'local', 'other'].includes(selected)) return ask('incomplete');
  if (selected === 'other') return ask('other-selected');
  if (selected === 'local') return other('local');
  if (selected === 'teamchat') return state.teamAvailable === true ? other('teamchat') : ask('unavailable');
  if (kind !== 'direct-decision') {
    if (selected !== 'auto') return ask('wrong-purpose');
    if (kind === 'local') return other('local');
    if (kind === 'group' && state.teamAvailable === true) return other('teamchat');
    return ask('wrong-purpose');
  }
  if (state.enabled !== true || state.configured !== true ||
      state.contactVerified !== true || state.allowedToSuggest !== true) return ask('not-ready');
  if (selected === 'aamio') return result('preview', 'aamio', 'selected');
  if (typeof state.teamAvailable !== 'boolean' || typeof state.preferPrivate !== 'boolean') return ask('incomplete');
  if (state.teamAvailable && !state.preferPrivate) return ask('choose-channel');
  return result('preview', 'aamio', state.teamAvailable ? 'private-preferred' : 'only-match');
}

module.exports = { plan };
