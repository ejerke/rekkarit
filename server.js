// Rekkaribongari server: serves public/ and stores saves as JSON files.
// No dependencies. Usernames are never written to disk or logs: each save
// is stored under SHA-256(SALT + lowercased username).
'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SALT = process.env.SALT || 'rekkari-v1:';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 64 * 1024;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const fileFor = name => {
  const id = crypto.createHash('sha256').update(SALT + name.trim().toLowerCase()).digest('hex');
  return path.join(DATA_DIR, id + '.json');
};

function cleanFound(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const [k, v] of Object.entries(src)) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= 1 && n <= 999 && typeof v === 'number' && Number.isFinite(v)) out[n] = v;
  }
  return out;
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}

function getName(body) {
  const n = body && typeof body.name === 'string' ? body.name.trim() : '';
  if (!n || n.length > 60) throw Object.assign(new Error('bad name'), { status: 400 });
  return n;
}

// Serialize writes per file so concurrent saves never interleave.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
  return next;
}

async function handleApi(req, res, route) {
  const body = await readJson(req);
  const file = fileFor(getName(body));
  if (route === 'load' && req.method === 'POST') {
    try { return send(res, 200, { found: cleanFound(JSON.parse(await fs.readFile(file, 'utf8')).found) }); }
    catch (e) { if (e.code === 'ENOENT') return send(res, 200, { found: {} }); throw e; }
  }
  if (route === 'change' && req.method === 'POST') {
    // Apply only the sent changes to the stored save; there is no way to
    // replace or delete a whole save through the API.
    const add = cleanFound(body.add);
    const remove = Array.isArray(body.remove) ? body.remove.slice(0, 1000) : [];
    const found = await withLock(file, async () => {
      let cur = {};
      try { cur = cleanFound(JSON.parse(await fs.readFile(file, 'utf8')).found); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      for (const [n, t] of Object.entries(add)) cur[n] = cur[n] ? Math.min(cur[n], t) : t;
      for (const n of remove) if (Number.isInteger(n)) delete cur[n];
      const tmp = file + '.' + process.pid + '.tmp';
      await fs.writeFile(tmp, JSON.stringify({ v: 1, found: cur, updated: Date.now() }));
      await fs.rename(tmp, file);
      return cur;
    });
    return send(res, 200, { found });
  }
  send(res, 405, { error: 'method not allowed' });
}

async function handleStatic(req, res, urlPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
  let rel = decodeURIComponent(urlPath);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found', 'text/plain');
  try {
    const buf = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  } catch { send(res, 404, 'Not found', 'text/plain'); }
}

const server = http.createServer(async (req, res) => {
  const urlPath = new URL(req.url, 'http://x').pathname;
  try {
    if (urlPath === '/healthz') return send(res, 200, { ok: true });
    const m = urlPath.match(/^\/api\/(load|change)$/);
    if (m) return await handleApi(req, res, m[1]);
    if (urlPath.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    await handleStatic(req, res, urlPath);
  } catch (e) {
    // Never log request bodies: they contain usernames.
    if (!e.status) console.error(`${req.method} ${urlPath} failed: ${e.message}`);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'server error' });
  }
});

fs.mkdir(DATA_DIR, { recursive: true }).then(() => {
  server.listen(PORT, () => console.log(`Rekkaribongari listening on :${PORT}, data in ${DATA_DIR}`));
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
