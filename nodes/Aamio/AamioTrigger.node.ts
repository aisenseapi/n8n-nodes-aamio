import { timingSafeEqual } from 'node:crypto';
import type { ICredentialTestFunction, IHookFunctions, INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData } from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

function authentic(expected: unknown, supplied: unknown) {
  return typeof expected === 'string' && typeof supplied === 'string' &&
    /^[A-Za-z0-9_-]{32,128}$/.test(expected) && /^[A-Za-z0-9_-]{32,128}$/.test(supplied) &&
    supplied.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
}

export class AamioTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'aamio Trigger',
    name: 'aamioTrigger',
    subtitle: 'Message or poke from a local listener',
    icon: { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' },
    group: ['trigger'],
    version: 1,
    description: 'Receive message and poke metadata from your trusted local aamio listener',
    defaults: { name: 'aamio Trigger' },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [{ name: 'aamioTriggerApi', required: true, testedBy: 'checkToken' }],
    webhooks: [{ name: 'default', httpMethod: 'POST', path: 'aamio-events', responseMode: 'onReceived', responseData: 'noData' }],
    properties: [{
      displayName: 'Use the production webhook URL in your local listener after testing. The listener checks senders. A poke or a message is never permission to act. Deduplicate by event_id before any side effect.',
      name: 'listenerNotice', type: 'notice', default: '',
    }],
  };

  methods = {
    credentialTest: {
      checkToken: (async (credentials) => authentic(credentials.data?.token, credentials.data?.token)
        ? { status: 'OK', message: 'Valid format. Test with your listener to check the connection.' }
        : { status: 'Error', message: 'Use 32 to 128 base64url characters.' }) satisfies ICredentialTestFunction,
    },
  };

  // n8n owns the endpoint. The listener is configured locally, with no remote subscription to delete.
  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions) {
        const data = this.getWorkflowStaticData('node');
        return !!data.listenerReady && data.webhookName === this.getWebhookName();
      },
      async create(this: IHookFunctions) {
        if (!this.getNodeWebhookUrl('default')) return false;
        const data = this.getWorkflowStaticData('node');
        data.webhookName = this.getWebhookName();
        data.listenerReady = true;
        return true;
      },
      async delete(this: IHookFunctions) {
        const data = this.getWorkflowStaticData('node');
        delete data.webhookName;
        delete data.listenerReady;
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const stop = (code: number): IWebhookResponseData => {
      this.getResponseObject().status(code).end();
      return { noWebhookResponse: true };
    };
    const headers = this.getHeaderData();
    const credential = await this.getCredentials('aamioTriggerApi');
    if (!authentic(credential.token, headers['x-aamio-token'])) return stop(403);
    if (typeof headers['content-type'] !== 'string' ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'])) return stop(415);
    const body = this.getBodyData();
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).sort().join(',') !== 'event_id,kind,sender_prefix,verified,version') return stop(400);
    const { version, kind, event_id, sender_prefix, verified } = body;
    if (version !== 1 || (kind !== 'message' && kind !== 'poke') || verified !== (kind === 'message') ||
        typeof event_id !== 'string' || !/^[a-f0-9]{64}$/.test(event_id) ||
        typeof sender_prefix !== 'string' || !/^[a-f0-9]{8}$/.test(sender_prefix)) return stop(400);
    // Only these fields cross the trust boundary. No webhook URL, headers, body text or addresses.
    const evidence = kind === 'message' ? 'listener_checked_signature' : 'board_attested';
    return { workflowData: [[{ json: { version, kind, event_id, sender_prefix, verified, evidence, approved: null } }]] };
  }
}
