#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { run } from './cli.ts';
import { connectVerified } from './database/connection.ts';
import { OpenTofu } from './infrastructure/open-tofu.ts';
import { readBaseImage } from './service-image/base-image.ts';

const stopping = new AbortController();
const args = process.argv.slice(2);
// A stopped run may have a token to revoke, or a service to close that it opened for its checks. A second Ctrl+C ends it at once.
process.once('SIGINT', () => {
  process.stderr.write('Stopping. Press Ctrl+C again to end at once.\n');
  stopping.abort();
});

async function ask(question: string): Promise<string> {
  if (!process.stdin.isTTY) return '';
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  lines.once('SIGINT', () => stopping.abort());
  try {
    return await lines.question(question, { signal: stopping.signal });
  } catch {
    return '';
  } finally {
    lines.close();
  }
}

process.exitCode = await run(args, {
  environment: process.env,
  fetch: globalThis.fetch,
  connect: connectVerified,
  infrastructure: (options) => new OpenTofu(options),
  baseImage: readBaseImage,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  ask,
  stop: stopping.signal,
});
