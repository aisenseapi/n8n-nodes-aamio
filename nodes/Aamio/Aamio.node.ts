import type { ICredentialTestFunction, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { exchange, identity, UserError } from './exchange';

export class Aamio implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'aamio',
    name: 'aamio',
    subtitle: '={{ $parameter["operation"] === "ask" ? "Ask and Wait" : $parameter["operation"] === "identity" ? "Check Identity" : "Send Encrypted Alert" }}',
    icon: { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' },
    usableAsTool: true,
    group: ['output'],
    version: 1,
    description: 'Send encrypted alerts and wait for signed replies from an aamio contact',
    defaults: { name: 'aamio' },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'aamioApi', required: true, testedBy: 'checkIdentity' }],
    properties: [
      {
        displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true,
        options: [
          { name: 'Ask and Wait', value: 'ask', action: 'Ask and wait for a reply',
            description: 'Ask one contact for a decision or text reply' },
          { name: 'Check Identity', value: 'identity', action: 'Check the sender identity',
            description: 'Show the sender public key without contacting the service' },
          { name: 'Send Encrypted Alert', value: 'send', action: 'Send an encrypted alert',
            description: 'Send a signed private message to your contact' },
        ],
        default: 'send',
      },
      {
        displayName: 'Message', name: 'message', type: 'string', typeOptions: { rows: 4 },
        displayOptions: { show: { operation: ['ask', 'send'] } },
        default: '', required: true, placeholder: 'We need four more tripods. Check the second warehouse?',
        description: 'Up to 5,600 characters. For questions, aamio adds reply instructions automatically.',
      },
      {
        displayName: 'Reply Type', name: 'replyType', type: 'options', required: true,
        displayOptions: { show: { operation: ['ask'] } },
        options: [{ name: 'Yes or No', value: 'decision' }, { name: 'Text', value: 'text' }],
        default: 'decision',
      },
      {
        displayName: 'Wait Time (Seconds)', name: 'waitSeconds', type: 'number', required: true,
        displayOptions: { show: { operation: ['ask'] } },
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

  methods = { credentialTest: {
    checkIdentity: (async function (credential) {
      const { privateKey, recipient } = credential.data ?? {};
      try {
        const sender = identity(privateKey, recipient);
        return { status: 'OK', message: 'Local check passed. Sender public key ' + sender.keys.public };
      } catch (e) {
        return { status: 'Error', message: e instanceof UserError ? e.message : 'Check the credential.' };
      }
    }) satisfies ICredentialTestFunction,
  } };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const outputs: INodeExecutionData[] = [];
    const items = this.getInputData();
    for (let i = 0; i < items.length; i++) {
      try {
        const cred = await this.getCredentials('aamioApi', i);
        const sender = identity(cred.privateKey, cred.recipient);
        const op = this.getNodeParameter('operation', i);
        if (op === 'identity') {
          outputs.push({ json: { senderPublicKey: sender.keys.public }, pairedItem: { item: i } });
          continue;
        }
        if (op !== 'ask' && op !== 'send') throw new UserError('Select an operation.');
        const text = this.getNodeParameter('message', i);
        const address = (this.getNodeParameter('options', i, {}) as { address?: unknown }).address ?? '';
        if (typeof text !== 'string' || typeof address !== 'string') throw new UserError('Use text for the message and address.');
        const json = await exchange(this, sender, {
          text, address: address.trim(),
          question: op === 'ask' ? {
            kind: this.getNodeParameter('replyType', i, 'decision') as 'text' | 'decision',
            seconds: this.getNodeParameter('waitSeconds', i, 120) as number,
          } : undefined,
        });
        outputs.push({ json, pairedItem: { item: i } });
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
