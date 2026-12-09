// Builds a JS snippet that uploads the Worker through the Cloudflare REST API
// (used when deploying without wrangler, e.g. from an automation runner).
// Reads binding IDs from .deploy.local.json (gitignored). Writes to stdout.
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, '.deploy.local.json'), 'utf8'));
const src = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const modules = [
  ['worker.js', 'application/javascript+module'],
  ['exif.js', 'application/javascript+module'],
  ['image-type.js', 'application/javascript+module'],
  ['login.html', 'text/plain'],
  ['app.html', 'text/plain'],
  ['style.css', 'text/plain'],
  ['client.js', 'text/plain'],
].map(([name, type]) => ({ name, type, code: src(name) }));
const bindings = [
  { type: 'd1', name: 'DB', id: cfg.d1Id },
  { type: 'kv_namespace', name: 'IMAGES_KV', namespace_id: cfg.kvId },
  { type: 'ai', name: 'AI' },
];
if (cfg.r2Bucket) bindings.push({ type: 'r2_bucket', name: 'PHOTOS', bucket_name: cfg.r2Bucket });
const metadata = {
  main_module: 'worker.js',
  compatibility_date: '2025-09-01',
  bindings,
  keep_bindings: ['secret_text'],
  observability: { enabled: true },
};
const out = `async () => {
  const modules = ${JSON.stringify(modules)};
  const metadata = ${JSON.stringify(metadata)};
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const m of modules) form.append(m.name, new Blob([m.code], { type: m.type }), m.name);
  const name = ${JSON.stringify(cfg.scriptName)};
  const up = await cloudflare.request({ method: 'PUT', path: \`/accounts/\${accountId}/workers/scripts/\${name}\`, body: form });
  const sub = await cloudflare.request({ method: 'POST', path: \`/accounts/\${accountId}/workers/scripts/\${name}/subdomain\`, body: { enabled: true, previews_enabled: false } });
  return { ok: up.success, id: up.result?.id, modified: up.result?.modified_on, bindings: (up.result?.bindings || []).map(b => b.type + ':' + b.name), subdomain: sub.result };
}`;
process.stdout.write(out);
