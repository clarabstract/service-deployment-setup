// Stands in for the `tofu` program itself: notes how it was called, and answers as OpenTofu would.
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
const [log, scenario, ...args] = process.argv.slice(2);
const command = args[0];
if (command !== 'version') {
  appendFileSync(log, `${JSON.stringify({
    args, cwd: process.cwd(), env: process.env, files: readdirSync('.').sort(),
    variables: JSON.parse(readFileSync('terraform.tfvars.json', 'utf8')), imports: existsSync('imports.tf') ? readFileSync('imports.tf', 'utf8') : '',
  })}\n`);
}
const change = (address, actions) => ({ address, type: address.split('.')[0], mode: 'managed', change: { actions } });
if (command === 'version') console.log(JSON.stringify({ terraform_version: scenario === 'old' ? '1.10.9' : '1.13.13' }));
if (command === 'plan') process.exitCode = scenario === 'same' ? 0 : 2;
if (command === 'show') {
  console.log(JSON.stringify({ resource_changes: scenario === 'deletes'
    ? [change('neon_project.service', ['delete', 'create'])]
    : [change('a.made', ['create']), change('a.same', ['no-op']), change('a.changed', ['update'])] }));
}
if (command === 'apply' && scenario === 'changes') {
  console.log(`a.made: Creating...\na.made: Creation complete after 1s [id=1]\na_secret = ${process.env.TF_VAR_script_secret}\n\nApply complete!`);
}
if (command === 'apply' && scenario === 'fails') {
  console.error(`Error: it printed ${process.env.TF_VAR_script_secret} and ${process.env.AUTH0_API_TOKEN}`);
  process.exitCode = 1;
}
