import type { ICredentialType, INodeProperties } from 'n8n-workflow';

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
}
