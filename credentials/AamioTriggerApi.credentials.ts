import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class AamioTriggerApi implements ICredentialType {
  name = 'aamioTriggerApi';
  displayName = 'Aamio Trigger API';
  icon = { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' } as const;
  documentationUrl = 'https://github.com/aisenseapi/n8n-nodes-aamio#receive-an-event';
  hideDomainRestrictionFields = true;
  properties: INodeProperties[] = [{
    displayName: 'Listener Token', name: 'token', type: 'string', typeOptions: { password: true },
    default: '', required: true,
    description: 'Use a separate random 32-byte secret encoded as base64url for each listener and workflow. Never paste an inbox key here.',
  }];
}
