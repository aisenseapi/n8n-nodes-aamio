import type { ICredentialDataDecryptedObject, ICredentialTestRequest, ICredentialType, IHttpRequestOptions, INodeProperties } from 'n8n-workflow';
import { connection } from '../nodes/Aamio/code';

export class AamioApi implements ICredentialType {
  name = 'aamioApi';
  displayName = 'Aamio API';
  icon = { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' } as const;
  documentationUrl = 'https://github.com/aisenseapi/n8n-nodes-aamio#connect-one-contact';
  // The code decides. A field that hides others would lose the two keys of an older setup: n8n drops hidden values.
  properties: INodeProperties[] = [
    {
      displayName: 'aamio Code',
      name: 'connectSecret',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description: 'In aamio, choose Connect a service and copy the code. Your contact is found by key while aamio is open. Enter PRACTICE to try a safe example.',
    },
    {
      displayName: 'Sender Seed',
      name: 'privateKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      description: 'Only without an aamio code. Use a separate 64-character hexadecimal seed for this workflow. Never use your personal key.',
    },
    {
      displayName: 'Recipient Public Key',
      name: 'recipient',
      type: 'string',
      default: '',
      description: 'Only without an aamio code. The full 43-character aamio key you confirmed with the recipient.',
    },
  ];

  // This credential signs aamio messages. It adds nothing to HTTP requests, so n8n need not ask where to allow it.
  hideDomainRestrictionFields = true;

  // n8n calls this before the test request. The code, or the two keys, is read here as in every run, and nothing is added to the request.
  async authenticate(credentials: ICredentialDataDecryptedObject, request: IHttpRequestOptions) {
    connection(credentials);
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
