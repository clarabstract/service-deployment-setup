#!/usr/bin/env node
import { openPage } from './browser.ts';
import { run } from './cli.ts';
import { connectVerified } from './database/connection.ts';
import { OpenTofu } from './infrastructure/open-tofu.ts';
import { readBaseImage } from './service-image/base-image.ts';
import { terminal } from './terminal.ts';

const stopping = new AbortController();
const args = process.argv.slice(2);
// A stopped run may have a token to revoke, or a service to close that it opened for its checks. A second Ctrl+C ends it at once.
process.once('SIGINT', () => {
  process.stderr.write('Stopping. Press Ctrl+C again to end at once.\n');
  stopping.abort();
});

process.exitCode = await run(args, {
  environment: process.env,
  fetch: globalThis.fetch,
  connect: connectVerified,
  infrastructure: (options) => new OpenTofu(options),
  baseImage: readBaseImage,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  readInput: async () => {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    return input;
  },
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  ...terminal(process.stdin, process.stderr, stopping),
  openPage: async (address, inPrivate) => process.stdin.isTTY && (await openPage(address, inPrivate)),
  stop: stopping.signal,
});
