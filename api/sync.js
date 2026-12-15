// Grove sync endpoint — stores end-to-end encrypted snapshots.
// The server never sees the passphrase or plaintext: the client sends an opaque id (SHA-256) and AES-GCM ciphertext.
// Storage: Upstash Redis when connected (built for frequent small writes; free tier 500K commands/month),
// otherwise the original Vercel Blob store.
import { get, put } from '@vercel/blob';
import { createClient } from 'redis';

const ID_RE = /^[a-f0-9]{64}$/;
const IMG_RE = /^img-[a-z0-9]{6,40}$/;
const MAX = 4 * 1024 * 1024;
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-grove-backend': backend(), ...headers } });

// Vercel's Upstash integration may add a custom prefix (e.g. STORAGE_KV_REST_API_URL), so match by suffix
const envBy = (...sufs) => { for (const suf of sufs) { const k = Object.keys(process.env).find((n) => n === suf || n.endsWith('_' + suf)); if (k && process.env[k]) return process.env[k]; } return ''; };
const REDIS_URL = envBy('UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL');
const REDIS_TOKEN = envBy('UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_TOKEN');
// Vercel's plain "Redis" option gives a single redis:// connection URL instead of the REST pair
const TCP_URL = envBy('REDIS_URL', 'KV_URL');
const backend = () => ((REDIS_URL && REDIS_TOKEN) || TCP_URL ? 'redis' : (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID) ? 'blob' : '');

let tcp = null; // reused across warm invocations
async function redis(cmd) {
  if (!(REDIS_URL && REDIS_TOKEN)) {
    if (!tcp) { tcp = createClient({ url: TCP_URL }); tcp.on('error', () => {}); }
    if (!tcp.isOpen) await tcp.connect();
    return tcp.sendCommand(cmd.map(String));
  }
  const r = await fetch(REDIS_URL, { method: 'POST', headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || `redis ${r.status}`);
  return j.result;
}
// compare-and-set: write only if the version still matches what the client last read
const CAS = "local cur = redis.call('GET', KEYS[2]) or '' if ARGV[2] ~= '' and cur ~= ARGV[2] then return -1 end redis.call('SET', KEYS[1], ARGV[1]) return redis.call('INCR', KEYS[2])";

function target(url) {
  const id = url.searchParams.get('id') || '';
  const img = url.searchParams.get('img') || '';
  if (!ID_RE.test(id)) return null;
  if (img && !IMG_RE.test(img)) return null;
  return { id, img, blobPath: img ? `grove/${id}/img/${img}.bin` : `grove/${id}/data.json`, key: img ? `grove:${id}:img:${img}` : `grove:${id}:data`, verKey: `grove:${id}:ver` };
}

export async function GET(request) {
  const url = new URL(request.url);
  const be = backend();
  if (url.searchParams.has('ping')) return json({ ok: true, ready: !!be, backend: be, redisVars: Object.keys(process.env).filter((n) => /KV_|REDIS|UPSTASH/.test(n)) });
  if (!be) return json({ error: 'storage-not-connected' }, 503);
  const t = target(url);
  if (!t) return json({ error: 'bad-request' }, 400);
  try {
    if (be === 'redis') {
      const [val, ver] = t.img ? [await redis(['GET', t.key]), ''] : await redis(['MGET', t.key, t.verKey]);
      if (!val) return json({ error: 'not-found' }, 404);
      return new Response(Buffer.from(val, 'base64'), { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-grove-backend': 'redis', 'x-grove-etag': String(ver || '') } });
    }
    const res = await get(t.blobPath, { access: 'private', useCache: false });
    if (!res || res.statusCode !== 200) return json({ error: 'not-found' }, 404);
    return new Response(res.stream, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-grove-backend': 'blob', 'x-grove-etag': String(res.blob.etag || '').replace(/^W\//, '') } });
  } catch (e) {
    if (e?.name === 'BlobNotFoundError' || /not.?found/i.test(String(e?.message))) return json({ error: 'not-found' }, 404);
    return json({ error: 'read-failed', detail: String(e?.message || e).slice(0, 200) }, 500);
  }
}

export async function PUT(request) {
  const be = backend();
  if (!be) return json({ error: 'storage-not-connected' }, 503);
  const url = new URL(request.url);
  const t = target(url);
  if (!t) return json({ error: 'bad-request' }, 400);
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX) return json({ error: 'too-large' }, 413);
  const rawMatch = request.headers.get('if-match') || '';
  try {
    if (be === 'redis') {
      const b64 = Buffer.from(body).toString('base64');
      if (t.img) { await redis(['SET', t.key, b64]); return json({ ok: true, etag: '' }); }
      const ver = await redis(['EVAL', CAS, '2', t.key, t.verKey, b64, rawMatch.replace(/"/g, '')]);
      if (Number(ver) === -1) return json({ error: 'conflict' }, 412);
      return json({ ok: true, etag: String(ver) });
    }
    const ifMatch = rawMatch ? `"${rawMatch.replace(/^W\//, '').replace(/"/g, '')}"` : undefined;
    const r = await put(t.blobPath, Buffer.from(body), {
      access: 'private', addRandomSuffix: false, allowOverwrite: true,
      contentType: 'application/octet-stream', cacheControlMaxAge: 60,
      ...(ifMatch ? { ifMatch } : {}),
    });
    return json({ ok: true, etag: r.etag });
  } catch (e) {
    if (e?.name === 'BlobPreconditionFailedError' || /precondition|etag mismatch/i.test(String(e?.message))) return json({ error: 'conflict' }, 412);
    return json({ error: 'write-failed', detail: String(e?.message || e).slice(0, 200) }, 500);
  }
}
