// Grove sync endpoint — stores end-to-end encrypted snapshots.
// The server never sees the passphrase or plaintext: the client sends an opaque id (SHA-256) and AES-GCM ciphertext.
// Storage split:
//   • notes (small, written often)  → Redis
//   • photos (big, written rarely)  → Vercel Blob file store
// Photos that were put in Redis earlier move to Blob by themselves (on upload or first read), freeing Redis.
import { get, put } from '@vercel/blob';
import { createClient } from 'redis';

const ID_RE = /^[a-f0-9]{64}$/;
const IMG_RE = /^img-[a-z0-9]{6,40}$/;
const MAX = 4 * 1024 * 1024;

// Vercel integrations may add a custom prefix (e.g. STORAGE_KV_REST_API_URL), so match by suffix
const envKeys = (suf) => Object.keys(process.env).filter((n) => (n === suf || n.endsWith('_' + suf)) && process.env[n]);
const envBy = (...sufs) => { for (const suf of sufs) { const k = envKeys(suf)[0]; if (k) return process.env[k]; } return ''; };
const REDIS_URL = envBy('UPSTASH_REDIS_REST_URL', 'KV_REST_API_URL');
const REDIS_TOKEN = envBy('UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_TOKEN');
const TCP_URL = envBy('REDIS_URL', 'KV_URL'); // Vercel's plain "Redis" option
const HAS_REDIS = !!((REDIS_URL && REDIS_TOKEN) || TCP_URL);
// if two Blob stores are connected, the prefixed one is the newer one
const blobKeys = envKeys('BLOB_READ_WRITE_TOKEN').sort((a, b) => (a === 'BLOB_READ_WRITE_TOKEN') - (b === 'BLOB_READ_WRITE_TOKEN'));
const BLOB_TOKEN = blobKeys.length ? process.env[blobKeys[0]] : '';
const HAS_BLOB = !!(BLOB_TOKEN || process.env.BLOB_STORE_ID);
const bopt = BLOB_TOKEN ? { token: BLOB_TOKEN } : {};
// the client re-uploads its photos whenever this label changes
const backend = () => (HAS_REDIS ? (HAS_BLOB ? 'redis+blob' : 'redis') : HAS_BLOB ? 'blob' : '');

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-grove-backend': backend(), ...headers } });
const bin = (data, etag = '') =>
  new Response(data, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-grove-backend': backend(), 'x-grove-etag': String(etag || '') } });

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
  return {
    id, img,
    blobPath: img ? `grove/${id}/img/${img}.bin` : `grove/${id}/data.json`,
    key: img ? `grove:${id}:img:${img}` : `grove:${id}:data`,
    verKey: `grove:${id}:ver`,
    inBlob: `grove:${id}:b:${img}`, // tiny marker: this photo lives in Blob
  };
}
const readStream = async (res) => Buffer.from(await new Response(res.stream).arrayBuffer());
const blobPut = (path, buf, extra = {}) => put(path, buf, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/octet-stream', cacheControlMaxAge: 60, ...bopt, ...extra });
async function blobGet(path) {
  try { const res = await get(path, { access: 'private', useCache: false, ...bopt }); return res && res.statusCode === 200 ? res : null; }
  catch (e) { if (e?.name === 'BlobNotFoundError' || /not.?found/i.test(String(e?.message))) return null; throw e; }
}
// store a photo in Blob and drop the Redis copy
async function photoToBlob(t, buf) {
  await blobPut(t.blobPath, buf);
  await redis(['SET', t.inBlob, '1']);
  await redis(['DEL', t.key]);
}

export async function GET(request) {
  const url = new URL(request.url);
  const be = backend();
  if (url.searchParams.has('ping')) return json({ ok: true, ready: !!be, backend: be });
  if (!be) return json({ error: 'storage-not-connected' }, 503);
  const t = target(url);
  if (!t) return json({ error: 'bad-request' }, 400);
  try {
    if (!HAS_REDIS) { // legacy: Blob only
      const res = await blobGet(t.blobPath);
      return res ? bin(res.stream, String(res.blob.etag || '').replace(/^W\//, '')) : json({ error: 'not-found' }, 404);
    }
    if (!t.img) {
      const [val, ver] = await redis(['MGET', t.key, t.verKey]);
      return val ? bin(Buffer.from(val, 'base64'), ver) : json({ error: 'not-found' }, 404);
    }
    // photo: Blob first, then the old Redis copy (moved to Blob on the way out)
    if (HAS_BLOB && (await redis(['EXISTS', t.inBlob]))) {
      const res = await blobGet(t.blobPath);
      if (res) return bin(res.stream);
    }
    const val = await redis(['GET', t.key]);
    if (!val) return json({ error: 'not-found' }, 404);
    const buf = Buffer.from(val, 'base64');
    if (HAS_BLOB) await photoToBlob(t, buf).catch(() => {});
    return bin(buf);
  } catch (e) {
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
    if (HAS_REDIS && !t.img) {
      const ver = await redis(['EVAL', CAS, '2', t.key, t.verKey, Buffer.from(body).toString('base64'), rawMatch.replace(/"/g, '')]);
      if (Number(ver) === -1) return json({ error: 'conflict' }, 412);
      return json({ ok: true, etag: String(ver) });
    }
    if (HAS_REDIS && t.img) {
      if (!HAS_BLOB) { await redis(['SET', t.key, Buffer.from(body).toString('base64')]); return json({ ok: true, etag: '' }); }
      // photos never change once made, so skip ones already in Blob (saves Blob writes)
      if (await redis(['EXISTS', t.inBlob])) { await redis(['DEL', t.key]); return json({ ok: true, etag: '', skipped: true }); }
      await photoToBlob(t, Buffer.from(body));
      return json({ ok: true, etag: '' });
    }
    // legacy: Blob only
    const ifMatch = rawMatch ? `"${rawMatch.replace(/^W\//, '').replace(/"/g, '')}"` : undefined;
    const r = await blobPut(t.blobPath, Buffer.from(body), ifMatch ? { ifMatch } : {});
    return json({ ok: true, etag: r.etag });
  } catch (e) {
    if (e?.name === 'BlobPreconditionFailedError' || /precondition|etag mismatch/i.test(String(e?.message))) return json({ error: 'conflict' }, 412);
    return json({ error: 'write-failed', detail: String(e?.message || e).slice(0, 200) }, 500);
  }
}
