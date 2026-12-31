// Everything the node does with the two keys, it does with a code from aamio. Runs node.test.mjs once more that way.
process.env.AAMIO_TEST_SETUP = 'code';
await import('./node.test.mjs');
