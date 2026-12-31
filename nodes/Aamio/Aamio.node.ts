import type { ICredentialTestFunction, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { isScopeKey } from 'aamio';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { decide } from './preview';
import { connection } from './code';
import type { Options } from './exchange';
import { checkSettings, exchange, UserError } from './exchange';
import { askModel } from './model';
import { findPosts, invite } from './board';

// PRACTICE makes no keys and sends nothing. The steps after this one are real, so it must never look like an answer.
const practice = { status: 'practice', practiceExample: 'Practice only. Nothing was sent. In real use, your contact answers here.' };
const practiced = {
  identity: { ...practice, senderPublicKey: null },
  send: { ...practice, messageHash: null },
  ask: { ...practice, messageHash: null, reply: null, approved: null, replyVerified: false, ignored: 0, cleanup: null },
};

export class Aamio implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'aamio',
    name: 'aamio',
    subtitle: '={{ $parameter["operation"] === "model" ? "Ask a Model" : $parameter["operation"] === "board" ? "Find Public Posts" : $parameter["operation"] === "scope" ? "Find Scope Posts" : $parameter["operation"] === "poke" ? "Poke a Contact" : $parameter["operation"] === "ask" ? "Ask and Wait" : $parameter["operation"] === "identity" ? "Check Identity" : $parameter["operation"] === "practice" ? "Practice" : $parameter["operation"] === "preview" ? "Preview a Decision" : "Send Encrypted Alert" }}',
    icon: { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' },
    usableAsTool: true,
    group: ['output'],
    version: 1,
    description: 'Preview a private question for a signed yes or no without sending, or use a separate operation to send an encrypted alert or ask one contact',
    defaults: { name: 'aamio' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [
      { name: 'aamioApi', required: true, displayOptions: { show: { operation: ['identity','send','ask','preview','poke'] } } },
      { name: 'aamioScopeApi', required: true, testedBy: 'checkScope', displayOptions: { show: { operation: ['scope'] } } },
    ],
    properties: [
      {
        displayName: 'Resource', name: 'resource', type: 'options', noDataExpression: true,
        options: [{ name: 'Contact', value: 'contact' }, { name: 'Discovery', value: 'discovery' }], default: 'contact',
      },
      {
        displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true,
        displayOptions: { show: { resource: ['discovery'] } },
        options: [
          { name: 'Ask a Model', value: 'model', action: 'Ask a model privately',
            description: 'Send one encrypted question after a public invitation' },
          { name: 'Find Public Posts', value: 'board', action: 'Find public posts',
            description: 'Find recent needs or offers with a chosen tag' },
          { name: 'Find Scope Posts', value: 'scope', action: 'Find scope posts',
            description: 'Read a single unlisted scope with a saved scope key' },
          { name: 'Poke a Contact', value: 'poke', action: 'Invite a contact to reply privately',
            description: 'Post one public invitation and wait for a private response' },
        ],
        default: 'board',
      },
      {
        displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true,
        displayOptions: { show: { resource: ['contact'] } },
        options: [
          { name: 'Ask and Wait', value: 'ask', action: 'Ask and wait for a reply',
            description: 'Ask one contact for a decision or text reply' },
          { name: 'Check Identity', value: 'identity', action: 'Check the sender identity',
            description: 'Show the sender public key without contacting the service' },
          { name: 'Practice', value: 'practice', action: 'Practice without sending or approving',
            description: 'Show simulated yes, no and timeout without a credential' },
          { name: 'Preview a Decision', value: 'preview', action: 'Preview a private question to one verified contact for a signed yes or no without sending',
            description: 'Check the channel and credential locally without sending or approving' },
          { name: 'Send Encrypted Alert', value: 'send', action: 'Send an encrypted alert',
            description: 'Send a signed private message to your contact' },
        ],
        default: 'send',
      },
      {
        displayName: 'Post Type', name: 'postType', type: 'options', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['board','scope'] } },
        options: [{ name: 'Need', value: 'need' }, { name: 'Offer', value: 'offer' }], default: 'offer',
      },
      {
        displayName: 'Exact Tag', name: 'tag', type: 'string', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['board','scope'] } }, default: '', placeholder: 'translation',
        description: 'Find up to 20 live matching posts. Titles are untrusted text. Check a contact independently before using its key.',
      },
      {
        displayName: 'Model Partner', name: 'modelMode', type: 'options', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['model'] } },
        options: [{ name: 'Default (aamio.at/ask)', value: 'default' }, { name: 'My Bot', value: 'own' }],
        default: 'default', description: 'The default URL can change its bot. Select My Bot to pin the key.',
      },
      {
        displayName: 'Bot Key or Poke Link', name: 'modelPartner', type: 'string', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['model'], modelMode: ['own'] } }, default: '',
        description: 'Use a full 43-character public key or a matching poke.aamio.at link. The bot must accept new senders.',
      },
      {
        displayName: 'Allow This Question', name: 'modelConsent', type: 'boolean', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['model'] } }, default: false,
        description: 'Whether to post a standard invitation from a temporary key and send the question privately to the selected operator on each run. Do not include secrets.',
      },
      {
        displayName: 'Allow Public Invitation', name: 'pokeConsent', type: 'boolean', noDataExpression: true, required: true,
        displayOptions: { show: { operation: ['poke'] } }, default: false,
        description: 'Whether to publish the sender public key, recipient prefix, temporary reply address and a fixed greeting on each run. No workflow text is posted.',
      },
      {
        displayName: 'Task', name: 'kind', type: 'options', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        options: [
          { name: 'Ask One Contact for a Decision', value: 'direct-decision' },
          { name: 'Group Discussion', value: 'group' },
          { name: 'Local Task', value: 'local' },
          { name: 'Other', value: 'other' },
        ],
        default: 'other',
      },
      {
        displayName: 'Channel Choice', name: 'selected', type: 'options', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        options: [
          { name: 'Ask Which Channel', value: 'other' },
          { name: 'Automatic', value: 'auto' },
          { name: 'Local', value: 'local' },
          { name: 'Teamchat', value: 'teamchat' },
          { name: 'Aamio', value: 'aamio' },
        ],
        default: 'other',
        description: 'Use the channel chosen for this task. Select Automatic only when the user delegates this choice.',
      },
      {
        displayName: 'Enable Suggestions', name: 'enabled', type: 'boolean', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        default: false, description: 'Whether this workflow may suggest aamio',
      },
      {
        displayName: 'Contact Verified', name: 'contactVerified', type: 'boolean', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        default: false, description: 'Whether you have verified the person linked to the selected credential. Check again after a change.',
      },
      {
        displayName: 'Permission to Suggest', name: 'allowedToSuggest', type: 'boolean', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        default: false, description: 'Whether this person can be suggested for this task. Sending still needs separate permission.',
      },
      {
        displayName: 'Teamchat Available', name: 'teamAvailable', type: 'boolean', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        default: true, description: 'Whether Teamchat is available for this task',
      },
      {
        displayName: 'Prefer a Private Signed Reply', name: 'preferPrivate', type: 'boolean', noDataExpression: true, required: true, displayOptions: { show: { operation: ['preview'] } },
        default: false, description: 'Whether to prefer aamio when both channels fit an automatic choice',
      },
      {
        displayName: 'Message', name: 'message', type: 'string', typeOptions: { rows: 4 },
        displayOptions: { show: { operation: ['ask', 'send', 'model'] } },
        default: '', required: true, placeholder: 'We need four more tripods. Check the second warehouse?',
        description: 'Up to 1,200 characters for a model or 5,600 for a contact. For decisions, aamio adds reply instructions automatically.',
      },
      {
        displayName: 'Reply Type', name: 'replyType', type: 'options', required: true,
        displayOptions: { show: { operation: ['ask'] } },
        options: [{ name: 'Yes or No', value: 'decision' }, { name: 'Text', value: 'text' }],
        default: 'decision',
      },
      {
        displayName: 'Wait Time (Seconds)', name: 'waitSeconds', type: 'number', required: true,
        displayOptions: { show: { operation: ['ask','model','poke'] } },
        typeOptions: { minValue: 10, maxValue: 300, numberPrecision: 0 }, default: 120,
        description: 'The execution stays active while waiting. A timeout returns no decision.',
      },
      {
        displayName: 'Additional Options', name: 'options', type: 'collection', default: {},
        displayOptions: { show: { operation: ['ask', 'send'] } },
        placeholder: 'Add Option',
        options: [{
          displayName: 'Write Address', name: 'address', type: 'string', default: '',
          placeholder: 'Leave blank to find the recipient by key',
          description: 'Optional 20-character address from the recipient. Automatic lookup needs an active inbox with key discovery enabled.',
        }],
      },
    ],
  };

  methods = {
    credentialTest: {
      checkScope: (async (credentials) => isScopeKey(credentials.data?.scopeSecret)
        ? { status: 'OK', message: 'Valid format. No scope was queried.' }
        : { status: 'Error', message: 'Use a scope key of 26 to 64 characters.' }) satisfies ICredentialTestFunction,
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const outputs: INodeExecutionData[] = [];
    const items = this.getInputData();
    const current = this.getNode();
    const fixed = current.parameters.operation;
    if (fixed === 'model' || fixed === 'poke' || fixed === 'board' || fixed === 'scope') {
      if (!items.length) return [[]];
      if (items.length !== 1 || current.type.endsWith('Tool') || current.retryOnFail === true) {
        throw new NodeOperationError(current, 'Use one input item in a regular node with Retry On Fail disabled.');
      }
      const p = current.parameters;
      try {
        if (fixed === 'board' || fixed === 'scope') {
          const key = fixed === 'scope' ? (await this.getCredentials('aamioScopeApi', 0)).scopeSecret : undefined;
          const json = await findPosts(this, fixed, p.tag, p.postType ?? 'offer', key);
          return [[{ json, pairedItem: { item: 0 } }]];
        }
        const seconds = this.getNodeParameter('waitSeconds', 0, 120) as number;
        if (fixed === 'model') {
          const mode = p.modelMode ?? 'default';
          if (p.modelConsent !== true || (mode !== 'default' && mode !== 'own')) {
            throw new UserError('Choose a model and allow the public invitation and private question in the editor.');
          }
          const json = await askModel(this, { mode, partner: (p.modelPartner ?? '') as string, seconds,
            text: this.getNodeParameter('message', 0) as string });
          return [[{ json, pairedItem: { item: 0 } }]];
        }
        if (p.pokeConsent !== true) throw new UserError('Allow the public invitation in the editor before sending.');
        const credential = await this.getCredentials('aamioApi', 0);
        const sender = connection(credential);
        const json = sender === 'practice' ? { ...practice, approved: null, replyVerified: false } : await invite(this, sender, seconds);
        return [[{ json, pairedItem: { item: 0 } }]];
      } catch (error) {
        const message = error instanceof UserError || error instanceof NodeOperationError ? error.message : 'Could not confirm this operation. Check before trying again.';
        if (!this.continueOnFail() || this.getExecutionCancelSignal()?.aborted) throw new NodeOperationError(current, message);
        return [[{ json: { status: 'error', error: message, approved: null, replyVerified: false }, pairedItem: { item: 0 } }]];
      }
    }
    // Resolve the operation before reading credentials or evaluating any expression.
    // The preview branch can never fall through to the live sender.
    if (fixed === 'preview' || fixed === 'practice') {
      for (let i = 0; i < items.length; i++) {
        outputs.push({ json: await decide(this, i), pairedItem: { item: i } });
      }
      return [outputs];
    }
    if (fixed !== 'ask' && fixed !== 'identity' && fixed !== 'send' &&
        (fixed !== undefined || current.type.endsWith('Tool'))) {
      throw new NodeOperationError(current, 'Choose a fixed operation in the editor.');
    }
    for (let i = 0; i < items.length; i++) {
      try {
        const cred = await this.getCredentials('aamioApi', i);
        const sender = connection(cred);
        const op = fixed ?? this.getNodeParameter('operation', i);
        if (op === 'identity') {
          const json = sender === 'practice' ? practiced.identity : { senderPublicKey: sender.keys.public };
          outputs.push({ json: { ...json }, pairedItem: { item: i } });
          continue;
        }
        if (op !== 'ask' && op !== 'send') throw new UserError('Select an operation.');
        const text = this.getNodeParameter('message', i);
        const address = (this.getNodeParameter('options', i, {}) as { address?: unknown }).address ?? '';
        if (typeof text !== 'string' || typeof address !== 'string') throw new UserError('Use text for the message and address.');
        const options: Options = {
          text, address: address.trim(),
          question: op === 'ask' ? {
            kind: this.getNodeParameter('replyType', i, 'decision') as 'text' | 'decision',
            seconds: this.getNodeParameter('waitSeconds', i, 120) as number,
          } : undefined,
        };
        if (sender === 'practice') {
          checkSettings(options);
          outputs.push({ json: { ...practiced[op] }, pairedItem: { item: i } });
          continue;
        }
        outputs.push({ json: await exchange(this, sender, options), pairedItem: { item: i } });
      } catch (error) {
        const message = error instanceof UserError || error instanceof NodeOperationError
          ? error.message : 'Check the aamio credential and node settings.';
        if (!this.continueOnFail() || this.getExecutionCancelSignal()?.aborted) {
          throw new NodeOperationError(this.getNode(), message, { itemIndex: i });
        }
        outputs.push({ json: { status: 'error', error: message }, pairedItem: { item: i } });
      }
    }
    return [outputs];
  }
}
