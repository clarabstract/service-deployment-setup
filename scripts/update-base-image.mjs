// Writes infra/base-image.json: the manifest and configuration of the image every service runs on.
// Usage: node scripts/update-base-image.mjs [tag of docker.io/library/node, or 24-slim]
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const tag = process.argv[2] ?? '24-slim';
const base = 'https://registry-1.docker.io/v2/library/node';
const { token } = await (await fetch('https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull')).json();
const get = async (path) => {
  const response = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json' },
  });
  if (!response.ok) throw new Error(`Docker Hub answered ${response.status} for ${path}`);
  return response.text();
};
const checked = (text, digest) => {
  if (`sha256:${createHash('sha256').update(text).digest('hex')}` !== digest) throw new Error(`Docker Hub's answer for ${digest} doesn't fit it`);
  return text;
};
const index = JSON.parse(await get(`/manifests/${tag}`));
const { digest } = index.manifests.find(({ platform }) => platform.os === 'linux' && platform.architecture === 'amd64');
const manifest = checked(await get(`/manifests/${digest}`), digest);
const { config } = JSON.parse(manifest);
writeFileSync(new URL('../infra/base-image.json', import.meta.url), `${JSON.stringify({
  image: `docker.io/library/node:${tag}`, digest, manifest: JSON.parse(manifest), config: JSON.parse(checked(await get(`/blobs/${config.digest}`), config.digest)),
}, null, 2)}\n`);
console.log(`${tag} is ${digest}`);
