// Ad-hoc harness for the family-photos worker: loads worker.js in Node by
// inlining the text modules it imports, then exercises the routes against
// in-memory D1/KV stubs. Not part of the app; run with `node test-worker.mjs`.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import assert from 'node:assert/strict';

const root = new URL('./', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
let src = read('src/worker.js');
src = src
  .replace("import LOGIN_HTML from './login.html';", `const LOGIN_HTML = ${JSON.stringify(read('src/login.html'))};`)
  .replace("import APP_HTML from './app.html';", `const APP_HTML = ${JSON.stringify(read('src/app.html'))};`)
  .replace("import STYLE_CSS from './style.css';", `const STYLE_CSS = ${JSON.stringify(read('src/style.css'))};`)
  .replace("import APP_JS from './client.js';", `const APP_JS = ${JSON.stringify(read('src/client.js'))};`);
const tmp = new URL('src/.worker-harness.mjs', root);
writeFileSync(tmp, src);
const worker = (await import(tmp.href + `?t=${Date.now()}`)).default;
unlinkSync(tmp);

const rows = new Map();
const kv = new Map();
const env = {
  FAMILY_PASSWORD: 'three family words 1234',
  SESSION_SECRET: 'test-secret',
  DB: {
    prepare(sql) {
      const stmt = {
        args: [],
        bind(...args) { stmt.args = args; return stmt; },
        async first() {
          if (/FROM photos WHERE id = \?/.test(sql)) return rows.get(stmt.args[0]) || null;
          if (/SUM\(size\)/.test(sql)) return { bytes: [...rows.values()].reduce((a, r) => a + (r.size || 0), 0) };
          return null;
        },
        async all() {
          if (/ORDER BY year IS NULL/.test(sql)) return { results: [...rows.values()] };
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO photos/.test(sql)) {
            const [id, year, year_source, taken_at, uploaded_at, filename, content_type, size, has_thumb, ai_note] = stmt.args;
            rows.set(id, { id, year, year_source, taken_at, uploaded_at, filename, content_type, size, has_thumb, ai_note });
            return { meta: { changes: 1 } };
          }
          if (/UPDATE photos/.test(sql)) {
            const row = rows.get(stmt.args[2]);
            if (!row) return { meta: { changes: 0 } };
            row.year = stmt.args[0]; row.year_source = stmt.args[1];
            return { meta: { changes: 1 } };
          }
          if (/DELETE FROM photos/.test(sql)) return { meta: { changes: rows.delete(stmt.args[0]) ? 1 : 0 } };
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
    async batch(list) { return Promise.all(list.map((s) => s.run())); },
  },
  IMAGES_KV: {
    async put(key, value, opts) { kv.set(key, { bytes: value, ct: opts?.metadata?.ct }); },
    async getWithMetadata(key) {
      const hit = kv.get(key);
      return hit ? { value: new Blob([hit.bytes]), metadata: { ct: hit.ct } } : { value: null, metadata: null };
    },
    async delete(key) { kv.delete(key); },
  },
};

const BASE = 'https://album.example.workers.dev';
const call = (path, init = {}) => worker.fetch(new Request(BASE + path, init), env);

// 1. unauthenticated access is refused
assert.equal((await call('/api/photos')).status, 401);
assert.equal((await call('/', { headers: { accept: 'text/html' } })).headers.get('location'), '/login');

// 2. 800 ms+ wrong-password answer, correct password issues a session cookie
let started = Date.now();
let res = await call('/login', { method: 'POST', body: new URLSearchParams({ password: 'nope' }), headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: BASE } });
assert.equal(res.status, 303);
assert.equal(res.headers.get('location'), '/login?e=1');
assert.ok(Date.now() - started >= 800, 'wrong password must be slowed down');

res = await call('/login', { method: 'POST', body: new URLSearchParams({ password: 'three family words 1234' }), headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: BASE } });
assert.equal(res.status, 303);
const cookie = res.headers.get('set-cookie').split(';')[0];
assert.match(cookie, /^fp_session=v1\.\d+\.[A-Za-z0-9_-]+$/);
const auth = { Cookie: cookie };

// 3. cross-site POST is refused
res = await call('/api/photos', { method: 'POST', headers: { ...auth, Origin: 'https://evil.example' }, body: new FormData() });
assert.equal(res.status, 403);

// 4. a renamed HTML file is not accepted as a photo
const evil = new FormData();
evil.append('file', new File([new TextEncoder().encode('<html><script>alert(1)</script></html>')], 'photo.jpg', { type: 'image/jpeg' }));
res = await call('/api/photos', { method: 'POST', headers: auth, body: evil });
assert.equal(res.status, 415, 'HTML bytes must be rejected even when named .jpg');

// 5. a real JPEG is accepted and stored with the type detected from its bytes
const jpeg = new Uint8Array(64);
jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const good = new FormData();
good.append('file', new File([jpeg], 'IMG_0001.JPG', { type: 'application/octet-stream' }));
res = await call('/api/photos', { method: 'POST', headers: auth, body: good });
assert.equal(res.status, 201);
let body = await res.json();
assert.equal(body.photo.contentType, 'image/jpeg');
assert.equal(body.photo.thumb, body.photo.src, 'no thumb when none was uploaded');

// 6. list returns the stored byte total
res = await call('/api/photos', { headers: auth });
body = await res.json();
assert.equal(body.photos.length, 1);
assert.equal(body.bytes, 64);

// 7. images come back with the stored image type only
res = await call(`/img/${body.photos[0].id}/orig`, { headers: auth });
assert.equal(res.status, 200);
assert.equal(res.headers.get('content-type'), 'image/jpeg');
assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

// 8. logout requires same-origin, then clears the cookie
res = await call('/logout', { method: 'POST', headers: { ...auth, Origin: 'https://evil.example' } });
assert.equal(res.status, 403);
res = await call('/logout', { method: 'POST', headers: { ...auth, Origin: BASE } });
assert.equal(res.status, 303);
assert.match(res.headers.get('set-cookie'), /Max-Age=0/);

// 9. manual year correction and deletion
res = await call(`/api/photos/${[...rows.keys()][0]}`, { method: 'PATCH', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ year: 1998 }) });
body = await res.json();
assert.equal(body.photo.year, 1998);
assert.equal(body.photo.yearSource, 'manual');
res = await call(`/api/photos/${[...rows.keys()][0]}`, { method: 'DELETE', headers: auth });
assert.equal(res.status, 200);
assert.equal(kv.size, 0, 'stored bytes are removed with the row');

console.log('FAMILY-PHOTOS WORKER TESTS OK');
