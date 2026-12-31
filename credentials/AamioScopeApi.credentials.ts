import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class AamioScopeApi implements ICredentialType {
  name = 'aamioScopeApi';
  displayName = 'Aamio Scope API';
  icon = { light: 'file:aamio.light.svg', dark: 'file:aamio.dark.svg' } as const;
  documentationUrl = 'https://github.com/aisenseapi/n8n-nodes-aamio#find-contacts';
  hideDomainRestrictionFields = true;
  properties: INodeProperties[] = [{
    displayName: 'Scope Key', name: 'scopeSecret', type: 'string', typeOptions: { password: true },
    default: '', required: true,
    description: 'The 26 to 64 character read key for one unlisted scope. The key is sent to board.aamio.at only.',
  }];
}
