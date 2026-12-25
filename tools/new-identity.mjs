import { generateSender } from './sender.mjs';

// Generate locally only. Keep the seed out of files, build logs and pipelines.
if (!process.stdout.isTTY || process.env.CI) {
  console.error('Open a private interactive terminal. This tool will not print a seed to a file, pipe or CI log.');
  process.exitCode = 1;
} else {
  const { seed, publicKey } = generateSender();
  try {
    console.log('Copy the sender seed only into the Sender Seed field in your n8n credential.');
    console.log('Do not share it. Clear the terminal and clipboard when finished.');
    console.log('Sender Seed (secret)   ' + seed.toString('hex'));
    console.log('Sender public key      ' + publicKey);
  } finally {
    seed.fill(0);
  }
}
