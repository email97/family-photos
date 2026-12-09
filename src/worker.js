import { readExifDate } from './exif.js';
import { detectImageType, SERVABLE_TYPES } from './image-type.js';
import LOGIN_HTML from './login.html';
import APP_HTML from './app.html';
import STYLE_CSS from './style.css';
import APP_JS from './client.js';

const COOKIE = 'fp_session';
const SESSION_DAYS = 60;
const AI_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const enc = new TextEncoder();

// ---------- helpers ----------
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' blob: data:; style-src 'self' https://cdn.jsdelivr.net; " +
    "font-src 'self' https://cdn.jsdelivr.net; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
function respond(body, init = {}) {
  const h = new Headers(init.headers || {});
  for (const [k, v] of Object.entries(SEC_HEADERS)) if (!h.has(k)) h.set(k, v);
  return new Response(body, { status: init.status || 200, headers: h });
}
const html = (s, status = 200) => respond(s, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
const json = (d, status = 200) => respond(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const redirect = (to, extra = {}) => respond(null, { status: 303, headers: { Location: to, ...extra } });
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmacKey(env) {
  if (!env.FAMILY_PASSWORD) throw new Error('FAMILY_PASSWORD secret is not set');
  // Key depends on the password too, so changing the password logs everyone out.
  const material = `${env.SESSION_SECRET || ''}\n${env.FAMILY_PASSWORD}`;
  return crypto.subtle.importKey('raw', enc.encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function sign(env, msg) {
  return b64url(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(msg)));
}
async function equalSecret(a, b) {
  // Compare via fixed-length digests to avoid leaking length/timing.
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  const ua = new Uint8Array(x), ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}
function getCookie(req, name) {
  const c = req.headers.get('Cookie') || '';
  for (const part of c.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}
async function makeSession(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = `v1.${exp}`;
  return `${payload}.${await sign(env, payload)}`;
}
async function isAuthed(req, env) {
  const v = getCookie(req, COOKIE);
  if (!v) return false;
  const m = /^v1\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(v);
  if (!m || +m[1] < Date.now() / 1000) return false;
  return equalSecret(m[2], await sign(env, `v1.${m[1]}`));
}
function sameOrigin(req) {
  const o = req.headers.get('Origin');
  return !o || o === new URL(req.url).origin;
}

// Password guessing gets slower instead of being answered instantly. The
// counter lives in this isolate only, so it is a speed bump, not a wall.
const loginFails = new Map();
const LOGIN_MAX_DELAY = 5000;
function clientKey(req) {
  return req.headers.get('CF-Connecting-IP') || 'unknown';
}
function noteLoginFailure(req) {
  const key = clientKey(req);
  const record = loginFails.get(key) || { count: 0 };
  record.count += 1;
  if (loginFails.size > 1000) loginFails.clear();
  loginFails.set(key, record);
  return Math.min(800 * 2 ** Math.min(record.count - 1, 3), LOGIN_MAX_DELAY);
}

// ---------- storage (R2 if bound, otherwise KV) ----------
function storage(env) {
  if (env.PHOTOS) {
    return {
      kind: 'r2', maxBytes: 50 * 1024 * 1024,
      put: (k, data, ct) => env.PHOTOS.put(k, data, { httpMetadata: { contentType: ct } }),
      get: async (k) => { const o = await env.PHOTOS.get(k); return o && { body: o.body, ct: o.httpMetadata?.contentType }; },
      del: (k) => env.PHOTOS.delete(k),
    };
  }
  return {
    kind: 'kv', maxBytes: 25 * 1024 * 1024 - 1024,
    put: (k, data, ct) => env.IMAGES_KV.put(k, data, { metadata: { ct } }),
    get: async (k) => { const r = await env.IMAGES_KV.getWithMetadata(k, { type: 'stream' }); return r.value && { body: r.value, ct: r.metadata?.ct }; },
    del: (k) => env.IMAGES_KV.delete(k),
  };
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, year INTEGER, year_source TEXT NOT NULL DEFAULT 'unknown', taken_at TEXT, uploaded_at TEXT NOT NULL, filename TEXT, content_type TEXT, size INTEGER, has_thumb INTEGER NOT NULL DEFAULT 0, ai_note TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS photos_year_idx ON photos (year DESC, taken_at DESC, uploaded_at DESC)`),
  ]);
  schemaReady = true;
}

// ---------- AI year estimate ----------
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function estimateYear(env, bytes, ct) {
  if (!env.AI) return null;
  const maxYear = new Date().getUTCFullYear();
  const prompt =
    `This is a family photo with no date metadata. Estimate the year it was most likely taken, using visual clues ` +
    `(photo/film quality, colour cast, print borders, fashion, hairstyles, cars, phones, interiors, signage). ` +
    `The answer must be between 1900 and ${maxYear}. Reply with ONLY compact JSON: ` +
    `{"year": <number>, "confidence": "low|medium|high", "reason": "<one short sentence in English>"}`;
  try {
    const out = await env.AI.run(AI_MODEL, {
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${ct || 'image/jpeg'};base64,${toBase64(bytes)}` } },
      ] }],
      max_tokens: 160,
      temperature: 0.2,
    });
    const text = typeof out?.response === 'string' ? out.response : JSON.stringify(out?.response ?? out);
    let year = null, reason = null, confidence = null;
    try {
      const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      year = parseInt(j.year, 10); reason = j.reason; confidence = String(j.confidence || '').toLowerCase();
    } catch {
      const m = /\b(19\d{2}|20\d{2})\b/.exec(text); if (m) year = +m[1];
    }
    if (!year || year < 1900 || year > maxYear) return null;
    const conf = ['low', 'medium', 'high'].includes(confidence) ? confidence : 'low';
    return { year, note: `${conf}|${String(reason || '').slice(0, 280)}` };
  } catch (e) {
    console.log('AI estimate failed', e?.message || e);
    return null;
  }
}

// ---------- API ----------
const rowOut = (r) => ({
  id: r.id, year: r.year, yearSource: r.year_source, takenAt: r.taken_at, uploadedAt: r.uploaded_at,
  filename: r.filename, contentType: r.content_type, size: r.size, aiNote: r.ai_note,
  thumb: `/img/${r.id}/${r.has_thumb ? 'thumb' : 'orig'}`, src: `/img/${r.id}/orig`,
});

async function listPhotos(env) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM photos ORDER BY year IS NULL, year DESC, COALESCE(taken_at, uploaded_at) DESC`
  ).all();
  const totals = await env.DB.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes FROM photos`).first();
  return json({ photos: results.map(rowOut), bytes: Number(totals?.bytes || 0) });
}

async function uploadPhoto(req, env) {
  const st = storage(env);
  const form = await req.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: '사진 파일이 없습니다.' }, 400);
  if (file.size > st.maxBytes) return json({ error: `파일이 너무 큽니다 (최대 ${Math.floor(st.maxBytes / 1048576)}MB).` }, 413);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const thumb = form.get('thumb');
  const thumbBytes = thumb && typeof thumb !== 'string' && thumb.size > 0 && thumb.size < 4 * 1024 * 1024
    ? new Uint8Array(await thumb.arrayBuffer()) : null;
  // Trust the bytes, not the browser's claimed type: a renamed file must not be
  // stored (and served back) as whatever it says it is.
  const ct = detectImageType(bytes);
  if (!ct) return json({ error: '이미지 파일만 올릴 수 있습니다.' }, 415);
  const id = `${Date.now().toString(36)}${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;

  const thumbType = thumbBytes ? detectImageType(thumbBytes) : null;
  const usableThumb = thumbType === 'image/jpeg' ? thumbBytes : null;

  let year = null, source = 'unknown', takenAt = null, note = null;
  const exif = readExifDate(bytes.buffer);
  if (exif) { year = exif.year; takenAt = exif.takenAt; source = 'exif'; }
  else {
    const aiInput = usableThumb ? [usableThumb, 'image/jpeg']
      : (bytes.length <= 3 * 1024 * 1024 && /^image\/(jpeg|png|webp|avif)$/.test(ct) ? [bytes, ct] : null);
    const guess = aiInput ? await estimateYear(env, aiInput[0], aiInput[1]) : null;
    if (guess) { year = guess.year; note = guess.note; source = 'ai'; }
  }

  await st.put(`orig/${id}`, bytes, ct);
  if (usableThumb) await st.put(`thumb/${id}`, usableThumb, 'image/jpeg');
  const name = String(file.name || '').slice(0, 200);
  await env.DB.prepare(
    `INSERT INTO photos (id, year, year_source, taken_at, uploaded_at, filename, content_type, size, has_thumb, ai_note) VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).bind(id, year, source, takenAt, new Date().toISOString(), name, ct, bytes.length, usableThumb ? 1 : 0, note).run();
  const row = await env.DB.prepare(`SELECT * FROM photos WHERE id = ?`).bind(id).first();
  return json({ photo: rowOut(row) }, 201);
}

async function updatePhoto(req, env, id) {
  const body = await req.json().catch(() => ({}));
  const y = body.year === null ? null : parseInt(body.year, 10);
  if (y !== null && (!(y >= 1900) || y > new Date().getUTCFullYear() + 1)) return json({ error: '연도를 확인해 주세요.' }, 400);
  const r = await env.DB.prepare(`UPDATE photos SET year = ?, year_source = ? WHERE id = ?`)
    .bind(y, y === null ? 'unknown' : 'manual', id).run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  return json({ photo: rowOut(await env.DB.prepare(`SELECT * FROM photos WHERE id = ?`).bind(id).first()) });
}

async function deletePhoto(env, id) {
  const st = storage(env);
  const r = await env.DB.prepare(`DELETE FROM photos WHERE id = ?`).bind(id).run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  await Promise.all([st.del(`orig/${id}`), st.del(`thumb/${id}`)]);
  return json({ ok: true });
}

async function serveImage(env, id, kind) {
  const obj = await storage(env).get(`${kind}/${id}`);
  if (!obj) return respond('not found', { status: 404 });
  // Only ever answer with a known image type: anything else is downloaded as
  // an opaque file instead of being rendered in our origin.
  const type = String(obj.ct || '').toLowerCase();
  const safe = SERVABLE_TYPES.has(type) ? type : 'application/octet-stream';
  const headers = {
    'Content-Type': safe,
    'Cache-Control': 'private, max-age=31536000, immutable',
  };
  if (safe === 'application/octet-stream') headers['Content-Disposition'] = 'attachment';
  return respond(obj.body, { headers });
}

// ---------- router ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;

    // Public: login page, its stylesheet and icon.
    if (p === '/style.css' && m === 'GET') return respond(STYLE_CSS, { headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    if (p === '/favicon.svg' && m === 'GET') return respond(FAVICON, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
    if (p === '/login' && m === 'GET') {
      if (await isAuthed(req, env)) return redirect('/');
      return html(LOGIN_HTML.replace('{{ERROR}}', url.searchParams.has('e') ? '<p class="login-error" role="alert">비밀번호가 맞지 않습니다.</p>' : ''));
    }
    if (p === '/login' && m === 'POST') {
      if (!sameOrigin(req)) return respond('forbidden', { status: 403 });
      const form = await req.formData().catch(() => null);
      const pw = form?.get('password');
      if (typeof pw === 'string' && env.FAMILY_PASSWORD && (await equalSecret(pw.trim(), env.FAMILY_PASSWORD))) {
        loginFails.delete(clientKey(req));
        const cookie = `${COOKIE}=${await makeSession(env)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
        return redirect('/', { 'Set-Cookie': cookie });
      }
      await new Promise((r) => setTimeout(r, noteLoginFailure(req))); // slow down guessing
      return redirect('/login?e=1');
    }
    if (p === '/logout' && m === 'POST') {
      if (!sameOrigin(req)) return respond('forbidden', { status: 403 });
      return redirect('/login', { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
    }

    // Everything below needs a valid session.
    if (!(await isAuthed(req, env))) {
      if (m === 'GET' && (p === '/' || p === '/index.html')) return redirect('/login');
      return json({ error: 'unauthorized' }, 401);
    }
    if (m !== 'GET' && m !== 'HEAD' && !sameOrigin(req)) return json({ error: 'bad origin' }, 403);

    try {
      if (p === '/' && m === 'GET') return html(APP_HTML.replace('{{STORAGE}}', storage(env).kind));
      if (p === '/app.js' && m === 'GET') return respond(APP_JS, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'private, no-cache' } });
      const img = /^\/img\/([a-z0-9]+)\/(thumb|orig)$/.exec(p);
      if (img && m === 'GET') return serveImage(env, img[1], img[2]);
      await ensureSchema(env);
      if (p === '/api/photos' && m === 'GET') return listPhotos(env);
      if (p === '/api/photos' && m === 'POST') return uploadPhoto(req, env);
      const one = /^\/api\/photos\/([a-z0-9]+)$/.exec(p);
      if (one && m === 'PATCH') return updatePhoto(req, env, one[1]);
      if (one && m === 'DELETE') return deletePhoto(env, one[1]);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      console.log('error', e?.stack || e);
      return json({ error: '서버에서 문제가 발생했습니다.' }, 500);
    }
  },
};

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#111"/><g fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><rect x="16" y="20" width="32" height="24" rx="5"/><circle cx="24.5" cy="28.5" r="2.4"/><path d="M48 38.5 40 31l-9.5 9.5"/></g></svg>`;
