import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ReadStream } from 'node:tty';
import { browserCommand, browserEnvironment } from '../../src/browser.ts';
import { stepText, wrap } from '../../src/layout.ts';
import { terminal } from '../../src/terminal.ts';

const DOWN = '\u001b[B';
const CHOICES = [{ value: 'not yet', name: 'Not done yet' }, { value: 'yes', name: 'It worked' }, { value: 'no', name: 'It failed' }] as const;

function keyboard({ isTTY = true } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY, setRawMode: () => input }) as unknown as ReadStream & PassThrough;
  // As with process.stderr, nothing that is piped into it ends it.
  const output = Object.assign(new PassThrough(), { end: () => output }) as PassThrough;
  let shown = '';
  output.on('data', (chunk) => { shown += chunk; });
  const stop = new AbortController();
  const until = async (text: string): Promise<void> => {
    const end = Date.now() + 5_000;
    while (!shown.includes(text)) {
      assert.ok(Date.now() < end, `never shown: ${text}\n${shown}`);
      await sleep(5);
    }
  };
  return { input, stop, until, shown: () => shown, ...terminal(input, output, stop) };
}

test('what was typed before a question is not its answer', async () => {
  const k = keyboard();
  k.input.write(`${DOWN}\r`);
  const picked = k.choose('Well?', CHOICES);
  await sleep(50);
  k.input.write('2\ry\r');
  assert.ok(!k.shown().includes('Well?'));
  await k.until('It failed');
  k.input.write(DOWN);
  k.input.write(DOWN);
  k.input.write('\r');
  assert.equal(await picked, 'no');

  k.input.write('yes\r');
  const typed = k.ask('Sure? ');
  await k.until('Sure? ');
  k.input.write('no\r');
  assert.equal(await typed, 'no');
});

test('a number picks a choice, other keys do nothing, and Enter alone picks the first', async () => {
  const k = keyboard();
  const first = k.choose('First?', CHOICES);
  await k.until('First?');
  k.input.write('2');
  k.input.write('\r');
  assert.equal(await first, 'yes');
  const second = k.choose('Second?', CHOICES);
  await k.until('Second?');
  k.input.write('x9');
  k.input.write('\r');
  assert.equal(await second, 'not yet');
  // What the start of a choice says is no way to pick it.
  for (const typed of ['i', 'it', 'It worked']) {
    const third = k.choose(`Typed ${typed}?`, CHOICES);
    await k.until(`Typed ${typed}?`);
    for (const key of typed) k.input.write(key);
    k.input.write('\r');
    assert.equal(await third, 'not yet', typed);
  }
});

test('Ctrl+C, the end of the input or a stop from outside ends a question, and nobody is asked after that', async () => {
  for (const end of ['\u0003', '\u0004', undefined]) {
    const k = keyboard();
    const picked = k.choose('Well?', CHOICES);
    await k.until('Well?');
    if (end === undefined) k.stop.abort();
    else k.input.write(end);
    assert.equal(await picked, undefined);
    assert.ok(k.stop.signal.aborted);
    assert.equal(await k.choose('Again?', CHOICES), undefined);
  }
  const early = keyboard();
  early.input.write('\u0003');
  assert.equal(await early.choose('Well?', CHOICES), undefined);
  assert.ok(early.stop.signal.aborted);
  assert.equal(early.shown(), '');

  const nobody = keyboard({ isTTY: false });
  assert.equal(await nobody.choose('Well?', CHOICES), undefined);
  assert.equal(await nobody.ask('Well? '), '');
});

test('a question that no longer matters ends without an answer, and stops nothing', async () => {
  const k = keyboard();
  const arrived = new AbortController();
  const picked = k.choose('Waiting?', CHOICES, arrived.signal);
  await k.until('Waiting?');
  arrived.abort();
  assert.equal(await picked, undefined);
  assert.ok(!k.stop.signal.aborted);
  assert.equal(await k.choose('Late?', CHOICES, arrived.signal), undefined);
  assert.ok(!k.shown().includes('Late?'));
  const next = k.choose('Next?', CHOICES);
  await k.until('Next?');
  k.input.write('2');
  k.input.write('\r');
  assert.equal(await next, 'yes');

  // Ctrl+C there still stops the command.
  const again = k.choose('Again?', CHOICES, new AbortController().signal);
  await k.until('Again?');
  k.input.write('\u0003');
  assert.equal(await again, undefined);
  assert.ok(k.stop.signal.aborted);
});

test('a browser is started with its own flag for a private window, and without the credentials', () => {
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const command = `"${chrome}" --single-argument %1`;
  assert.deepEqual(browserCommand(command, 'https://a/?b=1&c=2', true), { program: chrome, args: ['--incognito', 'https://a/?b=1&c=2'] });
  assert.deepEqual(browserCommand(command, 'https://a/', false), { program: chrome, args: ['https://a/'] });
  assert.deepEqual(browserCommand('"C:\\ff\\firefox.exe" -osint -url "%1"', 'https://a/', true)?.args, ['-private-window', 'https://a/']);
  assert.equal(browserCommand('"C:\\other.exe" "%1"', 'https://a/', false), undefined);
  assert.equal(browserCommand('', 'https://a/', false), undefined);
  assert.deepEqual(browserEnvironment({ Path: 'x', NEON_API_KEY: 'k', google_oauth_access_token: 't' }), { Path: 'x' });
});

test('steps break between words, and an address stays whole on its own line', () => {
  const address = `https://a/${'x'.repeat(200)}`;
  const text = stepText('Step 1 of 3: do it', ['word '.repeat(40).trim(), 'then this'], address);
  assert.ok(text.split('\n').every((line) => line.length <= 76 || line === `  ${address}`));
  assert.match(text, /^ {2}1\. word.*\n {5}word/m);
  assert.equal(wrap('a b'), 'a b');
});
