// The real OpenTofu, kept from the vendors: only `init` may use the network,
// for the providers. `plan` gets a proxy nobody answers at, and `apply` does
// nothing. The plan, as OpenTofu shows it, goes to the log.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [program, log, ...args] = process.argv.slice(2);
const command = args[0];
if (command === 'apply') process.exit(0);
const nowhere = 'http://127.0.0.1:9';
const env = command === 'init' ? process.env : { ...process.env, HTTPS_PROXY: nowhere, HTTP_PROXY: nowhere, NO_PROXY: '', no_proxy: '' };
const { status, stdout, stderr } = spawnSync(program, args, { env, encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
if (command === 'show') appendFileSync(log, stdout);
process.stdout.write(stdout ?? '');
process.stderr.write(stderr ?? '');
process.exitCode = status ?? 1;
