// Threads Note personal archive sync worker.
// Stores one archive JSON in KV. Token is never accepted or stored.
// First-run: POST /setup {password} sets salted PBKDF2 verifier, then locked.
const ORIGIN = 'https://subinan0204.github.io';
const MAX_BYTES = 20 * 1024 * 1024;

function cors(req) {
  const o = req.headers.get('Origin') || '';
  const h = { 'Vary': 'Origin' };
  if (o === ORIGIN) {
    h['Access-Control-Allow-Origin'] = ORIGIN;
    h['Access-Control-Allow-Methods'] = 'GET,PUT,POST,OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type,X-Archive-Password';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}
function json(req, obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });
}
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function derive(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return b64(bits);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function authed(req, env) {
  const pw = req.headers.get('X-Archive-Password') || '';
  if (!pw) return false;
  const [salt, verifier] = await Promise.all([env.ARCHIVE_KV.get('auth:salt'), env.ARCHIVE_KV.get('auth:verifier')]);
  if (!salt || !verifier) return false;
  return timingSafeEqual(await derive(pw, unb64(salt)), verifier);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    try {
      if (url.pathname === '/status' && req.method === 'GET') {
        const [verifier, meta] = await Promise.all([env.ARCHIVE_KV.get('auth:verifier'), env.ARCHIVE_KV.get('archive:meta', 'json')]);
        return json(req, { ok: true, configured: !!verifier, hasArchive: !!meta, updatedAt: meta?.updatedAt || null });
      }
      if (url.pathname === '/public' && req.method === 'GET') {
        const archive = await env.ARCHIVE_KV.get('archive', 'json');
        if (!archive) return json(req, { ok: false, error: 'empty' }, 404);
        const profile = archive.profile ? { name: archive.profile.name, username: archive.profile.username, threads_biography: archive.profile.threads_biography, threads_profile_picture_url: archive.profile.threads_profile_picture_url } : null;
        const pub = { posts: archive.posts || [], profile, snaps: archive.snaps || [], replies: archive.replies || [], settings: { keywords: archive.settings?.keywords || [] }, sync: archive.sync || null, exportedAt: archive.exportedAt, public: true };
        return new Response(JSON.stringify(pub), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=60' } });
      }
      if (url.pathname === '/setup' && req.method === 'POST') {
        if (await env.ARCHIVE_KV.get('auth:verifier')) return json(req, { ok: false, error: 'already-configured' }, 409);
        const body = await req.json().catch(() => null);
        const pw = String(body?.password || '');
        if (pw.length < 6) return json(req, { ok: false, error: 'password-too-short' }, 400);
        const salt = crypto.getRandomValues(new Uint8Array(16));
        await env.ARCHIVE_KV.put('auth:salt', b64(salt.buffer));
        await env.ARCHIVE_KV.put('auth:verifier', await derive(pw, salt));
        return json(req, { ok: true, configured: true });
      }
      if (url.pathname === '/archive' && (req.method === 'GET' || req.method === 'PUT')) {
        if (!(await authed(req, env))) return json(req, { ok: false, error: 'unauthorized' }, 401);
        if (req.method === 'GET') {
          const [archive, meta] = await Promise.all([env.ARCHIVE_KV.get('archive'), env.ARCHIVE_KV.get('archive:meta', 'json')]);
          if (!archive) return json(req, { ok: false, error: 'empty' }, 404);
          return new Response(archive, { headers: { 'Content-Type': 'application/json', 'X-Archive-Updated-At': meta?.updatedAt || '', ...cors(req), 'Access-Control-Expose-Headers': 'X-Archive-Updated-At' } });
        }
        const text = await req.text();
        if (text.length > MAX_BYTES) return json(req, { ok: false, error: 'too-large' }, 413);
        let obj; try { obj = JSON.parse(text); } catch { return json(req, { ok: false, error: 'bad-json' }, 400); }
        if (!obj || !Array.isArray(obj.posts)) return json(req, { ok: false, error: 'bad-archive' }, 400);
        // Never store tokens, even if a client mistakenly sends them.
        const clean = { posts: obj.posts, profile: obj.profile ?? null, snaps: obj.snaps ?? [], replies: obj.replies ?? [], settings: obj.settings ?? {}, sync: obj.sync ?? null, format: 'threads-note-backup-v1', exportedAt: obj.exportedAt || new Date().toISOString() };
        const updatedAt = new Date().toISOString();
        await env.ARCHIVE_KV.put('archive', JSON.stringify(clean));
        await env.ARCHIVE_KV.put('archive:meta', JSON.stringify({ updatedAt, posts: clean.posts.length }));
        return json(req, { ok: true, updatedAt, posts: clean.posts.length });
      }
      return json(req, { ok: false, error: 'not-found' }, 404);
    } catch (e) {
      return json(req, { ok: false, error: 'server-error' }, 500);
    }
  }
};
