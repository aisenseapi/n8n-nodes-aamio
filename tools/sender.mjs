import { generateKeyPairSync } from 'node:crypto';

export function generateSender() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    seed: Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url'),
    publicKey: publicKey.export({ format: 'jwk' }).x,
  };
}
