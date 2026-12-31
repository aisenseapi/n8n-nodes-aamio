export function plan(settings: Record<string, unknown>): {
  next: 'preview' | 'clarify' | 'other';
  channel: 'aamio' | 'teamchat' | 'local' | null;
  canSend: false;
  reason: string;
};
