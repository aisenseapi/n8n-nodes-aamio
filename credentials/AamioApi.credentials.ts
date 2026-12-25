import type { ICredentialDataDecryptedObject, ICredentialTestRequest, ICredentialType, IHttpRequestOptions, INodeProperties } from 'n8n-workflow';
import { identity } from '../nodes/Aamio/exchange';

export class AamioApi implements ICredentialType {
  name = 'aamioApi';
  displayName = 'Aamio API';
  icon = { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' } as const;
  documentationUrl = 'https://github.com/aisenseapi/n8n-nodes-aamio#connect-one-contact';
  properties: INodeProperties[] = [
    {
      displayName: 'Sender Seed',
      name: 'privateKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description: 'Use a separate 64-character hexadecimal seed for this workflow. Never use your personal key.',
    },
    {
      displayName: 'Recipient Public Key',
      name: 'recipient',
      type: 'string',
      default: '',
      required: true,
      description: 'The full 43-character aamio key you confirmed with the recipient',
    },
  ];

  // This credential signs aamio messages. It adds nothing to HTTP requests, so n8n need not ask where to allow it.
  hideDomainRestrictionFields = true;

  // n8n calls this before the test request. Both keys are checked here, and neither is added to the request.
  async authenticate(credentials: ICredentialDataDecryptedObject, request: IHttpRequestOptions) {
    identity(credentials.privateKey, credentials.recipient);
    return request;
  }

  test: ICredentialTestRequest = {
    request: {
      baseURL: 'https://aamio.at',
      url: '/health',
      method: 'GET',
    },
  };
}
