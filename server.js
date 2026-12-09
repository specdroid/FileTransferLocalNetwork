'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const express = require('express');
const WebSocket = require('ws');
const qrcode = require('qrcode');
const { Bonjour } = require('bonjour-service');
const { generate } = require('selfsigned');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const paths = () => ({ data: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')), uploads: path.resolve(process.env.UPLOADS_DIR || path.join(ROOT, 'uploads')) });
const maxFileSize = () => Number(process.env.MAX_FILE_SIZE || 10 * 1024 ** 3);
const passcode = () => process.env.PASSCODE || '';

function sanitizeFilename(name) {
  const segments = String(name || 'file').normalize('NFC').split(/[\\/]+/);
  const leaf = segments[segments.length - 1] || 'file';
  const normalized = leaf.replace(/[\0-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
  return (normalized || 'file').slice(0, 240);
}
function escapeDisposition(name, inline = false) {
  const safe = sanitizeFilename(name).replace(/["\r\n]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${safe.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}
function fmtBytes(n) { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let x = n, i = 0; while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; } return `${x.toFixed(x < 10 ? 1 : 0)} ${u[i]}`; }
const MAX_HISTORY_MESSAGES = 5000;
const sessions = new Map(); // token -> { userId } — issued on WebSocket auth, guards HTTP endpoints when a passcode is set
function sessionTokenFrom(req) {
  const auth = String(req.get('authorization') || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return String(req.get('x-session-token') || req.query.token || '').trim();
}
function requireSession(req, res, next) {
  if (!passcode()) return next();
  if (sessions.has(sessionTokenFrom(req))) return next();
  res.status(401).json({ error: 'Unauthorized: a valid session token is required' });
}
async function deleteUploads(files) {
  const { uploads } = paths();
  for (const f of files || []) {
    if (!f || !/^[a-f0-9-]{36}$/i.test(String(f.id || ''))) continue;
    await Promise.all([fsp.rm(path.join(uploads, `${f.id}.bin`), { force: true }), fsp.rm(path.join(uploads, `${f.id}.json`), { force: true })]);
  }
}
function createRateLimiter({ limit = 60, windowMs = 60_000 } = {}) {
  const clients = new Map();
  return (key) => {
    const now = Date.now();
    let entry = clients.get(key);
    if (!entry || now >= entry.until) { entry = { count: 0, until: now + windowMs }; clients.set(key, entry); }
    entry.count++;
    if (clients.size > 2000) for (const [k, v] of clients) if (now >= v.until) clients.delete(k);
    return entry.count <= limit;
  };
}
async function nextPort(port) {
  for (let candidate = Number(port) || 3000; candidate <= 65535; candidate++) {
    const available = await new Promise((resolve) => {
      const server = netServer();
      server.once('error', () => resolve(false));
      server.listen(candidate, '0.0.0.0', () => server.close(() => resolve(true)));
    });
    if (available) return candidate;
  }
  throw new Error('No available TCP port found');
}
function netServer() { return require('node:net').createServer(); }
function lanAddresses() {
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) for (const item of entries || []) {
    if (item.family === 'IPv4' && !item.internal) result.push(item.address);
  }
  return [...new Set(result)];
}
const VIRTUAL_HINT = /tailscale|radmin|virtual|vmware|vbox|hyper-?v|vethernet|docker|bluetooth|loopback|wsl/i;
function lanCandidates() {
  const list = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) for (const item of entries || []) {
    if (item.family !== 'IPv4' || item.internal || item.address.startsWith('169.254.')) continue;
    let score = 0;
    if (VIRTUAL_HINT.test(name)) score -= 100;
    if (/^192\.168\./.test(item.address)) score += 15;
    else if (/^10\./.test(item.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(item.address)) score += 10;
    else score -= 25; // public/CGNAT-style range: never the router LAN address
    if (/wi-?fi|wlan|wireless/i.test(name)) score += 8;
    else if (/^eth(ernet)?\d*$|^en\d+$/i.test(name)) score += 5;
    list.push({ name, address: item.address, score });
  }
  return list.sort((a, b) => b.score - a.score);
}
function primaryLanAddress() { return lanCandidates()[0] || null; }
async function ensureCertificate() {
  const { data } = paths();
  await fsp.mkdir(data, { recursive: true });
  const keyPath = path.join(data, 'https-key.pem');
  const certPath = path.join(data, 'https-cert.pem');
  try { return { key: await fsp.readFile(keyPath), cert: await fsp.readFile(certPath) }; }
  catch { /* create on first HTTPS launch */ }
  const attrs = [{ name: 'commonName', value: 'chat.local' }];
  const names = ['chat.local', 'localhost', ...lanAddresses()];
  const pair = await generate(attrs, { keySize: 2048, days: 825, extensions: [{ name: 'subjectAltName', altNames: names.map((value) => ({ type: value.includes('.') && /^[0-9.]+$/.test(value) ? 7 : 2, value })) }] });
  await fsp.writeFile(keyPath, pair.private, { mode: 0o600 });
  await fsp.writeFile(certPath, pair.cert);
  return { key: pair.private, cert: pair.cert };
}
function makeApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '128kb' }));
  app.use(express.static(PUBLIC, { etag: true, maxAge: 0 }));
  app.get('/api/config', (_req, res) => res.json({ passcodeRequired: Boolean(passcode()), maxFileSize: maxFileSize(), secureContext: Boolean(process.env.HTTPS === '1') }));
  app.get('/qr', async (req, res) => {
    const url = (options.qrUrl ? options.qrUrl() : '') || `${req.protocol}://${req.get('host')}`;
    try {
      const svg = await qrcode.toString(url, { type: 'svg', margin: 2, color: { dark: '#075e54', light: '#ffffff' } });
      res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pair a device</title><style>body{font-family:system-ui;background:#f6f4ee;color:#14251f;margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;box-sizing:border-box}main{background:#fff;border-radius:18px;padding:28px;box-shadow:0 10px 40px #0001;text-align:center;max-width:92vw}svg{width:min(70vw,340px);height:auto}h1{font-size:19px;margin:0 0 6px}p{font-size:13px;color:#5c6f66;margin:0 0 16px}a{color:#087868;font-weight:600;word-break:break-all;text-decoration:none}@media(prefers-color-scheme:dark){body{background:#101a17}main{background:#18231f;color:#e5eee9}p{color:#a9bbb2}}</style></head><body><main><h1>Scan to join this chat</h1><p>Connect the phone to the same Wi-Fi first, then scan with the camera.</p>${svg}<p><a href="${url}">${url}</a></p></main></body></html>`);
    } catch { res.status(500).type('html').send('<h1>QR generation failed</h1>'); }
  });
  app.get('/api/history', requireSession, async (req, res) => {
    const before = Number(req.query.before) || Infinity;
    try {
      const { data: dataDir } = paths();
      const historyFile = path.join(dataDir, 'messages.ndjson');
      const data = await fsp.readFile(historyFile, 'utf8').catch(() => '');
      const all = data.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((m) => m && m.seq < before);
      const messages = all.slice(-100);
      res.json({ messages, hasMore: all.length > messages.length });
    } catch { res.status(500).json({ error: 'History unavailable' }); }
  });
  app.get('/api/files/:id', requireSession, async (req, res) => {
    if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.sendStatus(404);
    const { uploads } = paths();
    let meta;
    try { meta = JSON.parse(await fsp.readFile(path.join(uploads, `${req.params.id}.json`), 'utf8')); }
    catch { return res.sendStatus(404); }
    const filePath = path.join(uploads, `${req.params.id}.bin`);
    try {
      await fsp.stat(filePath);
      const mime = String(meta.mime || 'application/octet-stream');
      const isMedia = /^(image|video|audio)\//.test(mime);
      const forceDownload = req.query.download === '1';
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', escapeDisposition(meta.name, isMedia && !forceDownload));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.sendFile(filePath, { acceptRanges: true, lastModified: false }, (err) => { if (err && !res.headersSent) res.status(err.statusCode || 500).end(); });
    } catch { res.sendStatus(404); }
  });
  app.post('/api/upload', requireSession, async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (!uploadLimiter(ip)) return res.status(429).json({ error: 'Too many uploads. Try again shortly.' });
    const original = sanitizeFilename(decodeURIComponent(req.get('x-file-name') || 'file'));
    const expected = Number(req.get('x-file-size'));
    if (!Number.isSafeInteger(expected) || expected < 0 || expected > maxFileSize()) return res.status(413).json({ error: `File exceeds the ${fmtBytes(maxFileSize())} limit` });
    const id = crypto.randomUUID();
    const { uploads } = paths();
    const filePath = path.join(uploads, `${id}.bin`);
    const metaPath = path.join(uploads, `${id}.json`);
    await fsp.mkdir(uploads, { recursive: true });
    let bytes = 0;
    const out = fs.createWriteStream(filePath, { flags: 'wx' });
    req.on('data', (chunk) => { bytes += chunk.length; if (bytes > maxFileSize() || bytes > expected) req.destroy(new Error('Upload size limit exceeded')); });
    try {
      await new Promise((resolve, reject) => { req.pipe(out); out.once('finish', resolve); out.once('error', reject); req.once('error', reject); });
      if (bytes !== expected) throw new Error(`Expected ${expected} bytes but received ${bytes}`);
      const meta = { id, name: original, size: bytes, mime: String(req.get('x-file-type') || 'application/octet-stream').slice(0, 200), uploadedAt: new Date().toISOString() };
      await fsp.writeFile(metaPath, JSON.stringify(meta), { flag: 'wx' });
      res.json(meta);
    } catch (error) {
      out.destroy();
      await Promise.all([fsp.rm(filePath, { force: true }), fsp.rm(metaPath, { force: true })]);
      if (!res.headersSent) res.status(400).json({ error: error.message || 'Upload failed' });
    }
  });
  return app;
}
const uploadLimiter = createRateLimiter({ limit: 30, windowMs: 60_000 });
const messageLimiter = createRateLimiter({ limit: 120, windowMs: 60_000 });
function startWebSocket(server) {
  const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });
  const clients = new Map();
  let sequence = 0;
  const historyPath = () => path.join(paths().data, 'messages.ndjson');
  async function loadSequence() {
    try { const s = JSON.parse(await fsp.readFile(path.join(paths().data, 'seq.json'), 'utf8')); sequence = Number(s.seq) || 0; return; } catch {}
    try { const stat = await fsp.stat(historyPath()); if (!stat.size) return; const fd = await fsp.open(historyPath(), 'r'); const size = Math.min(stat.size, 1024 * 1024); const b = Buffer.alloc(size); await fd.read(b, 0, size, stat.size - size); await fd.close(); const lines = b.toString().trim().split('\n'); for (const line of lines.reverse()) { try { sequence = Number(JSON.parse(line).seq) || 0; break; } catch {} } } catch {}
  }
  const ready = loadSequence();
  const broadcast = (data, except) => {
    const payload = JSON.stringify(data);
    for (const ws of wss.clients) if (ws !== except && ws.readyState === WebSocket.OPEN) ws.send(payload);
  };
  let historyLock = Promise.resolve();
  const withHistoryLock = (fn) => { const run = historyLock.then(fn, fn); historyLock = run.then(() => {}, () => {}); return run; };
  const append = (item) => withHistoryLock(async () => {
    const { data } = paths(); await fsp.mkdir(data, { recursive: true });
    const file = path.join(data, 'messages.ndjson');
    await fsp.appendFile(file, `${JSON.stringify(item)}\n`);
    await fsp.writeFile(path.join(data, 'seq.json'), JSON.stringify({ seq: sequence }), 'utf8').catch(() => {});
    const stat = await fsp.stat(file).catch(() => null);
    if (stat && stat.size > 2 * 1024 * 1024) {
      const lines = (await fsp.readFile(file, 'utf8')).split('\n').filter(Boolean);
      await fsp.writeFile(`${file}.tmp`, `${lines.slice(-MAX_HISTORY_MESSAGES).join('\n')}\n`);
      await fsp.rename(`${file}.tmp`, file);
    }
  });
  const transformHistory = (keep) => withHistoryLock(async () => {
    const file = historyPath();
    const lines = (await fsp.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const out = [];
    for (const line of lines) { let item; try { item = JSON.parse(line); } catch { continue; } const res = keep(item); if (res) out.push(JSON.stringify(res)); }
    await fsp.writeFile(`${file}.tmp`, out.length ? `${out.join('\n')}\n` : '');
    await fsp.rename(`${file}.tmp`, file);
    return out.length;
  });
  wss.on('connection', async (ws, req) => {
    await ready;
    const ip = req.socket.remoteAddress || 'unknown';
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', async (raw) => {
      if (!messageLimiter(ip)) return ws.send(JSON.stringify({ type: 'error', error: 'Message rate limit reached' }));
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'auth') {
        if (passcode() && msg.passcode !== passcode()) { ws.send(JSON.stringify({ type: 'auth', ok: false })); return ws.close(4001, 'Invalid passcode'); }
        let userId, token;
        if (msg.token && sessions.has(String(msg.token))) { userId = sessions.get(String(msg.token)).userId; token = String(msg.token); }
        else {
          userId = String(msg.userId || crypto.randomUUID()).slice(0, 80);
          token = crypto.randomUUID();
          if (sessions.size > 500) for (const [k, v] of sessions) { sessions.delete(k); break; }
          sessions.set(token, { userId });
        }
        ws.authenticated = true;
        ws.user = { id: userId, name: String(msg.name || 'Guest').slice(0, 40), token };
        clients.set(ws, ws.user);
        ws.send(JSON.stringify({ type: 'auth', ok: true, userId, token }));
        broadcast({ type: 'presence', users: [...clients.values()] });
        return;
      }
      if (!ws.authenticated) return;
      if (msg.type === 'chat') {
        const text = String(msg.text || '').slice(0, 20_000).trim(); if (!text) return;
        const item = { type: 'message', id: String(msg.id || crypto.randomUUID()).slice(0, 80), seq: ++sequence, userId: ws.user.id, name: ws.user.name, text, createdAt: new Date().toISOString() };
        try { await append(item); broadcast(item); ws.send(JSON.stringify({ type: 'ack', id: item.id, seq: item.seq })); } catch { ws.send(JSON.stringify({ type: 'error', error: 'Could not save message' })); }
      } else if (msg.type === 'file') {
        const list = Array.isArray(msg.files) ? msg.files.slice(0, 10) : (msg.file ? [msg.file] : []);
        const clean = [];
        for (const f of list) {
          if (!f || !/^[a-f0-9-]{36}$/i.test(String(f.id || '')) || !Number.isSafeInteger(Number(f.size)) || Number(f.size) < 0 || Number(f.size) > maxFileSize()) continue;
          clean.push({ id: String(f.id).toLowerCase(), name: sanitizeFilename(f.name), size: Number(f.size), mime: String(f.mime || 'application/octet-stream').slice(0, 200) });
        }
        if (!clean.length) return;
        const caption = String(msg.caption || '').slice(0, 2000).trim();
        const item = { type: 'file', id: String(msg.id || crypto.randomUUID()).slice(0, 80), seq: ++sequence, userId: ws.user.id, name: ws.user.name, files: clean, caption: caption || undefined, createdAt: new Date().toISOString() };
        try { await append(item); broadcast(item); ws.send(JSON.stringify({ type: 'ack', id: item.id, seq: item.seq })); } catch { ws.send(JSON.stringify({ type: 'error', error: 'Could not save file message' })); }
      } else if (msg.type === 'sticker') {
        const src = String(msg.src || '');
        if (!/^\/stickers\/[A-Za-z0-9_-]+\.gif$/.test(src)) return;
        const item = { type: 'sticker', id: String(msg.id || crypto.randomUUID()).slice(0, 80), seq: ++sequence, userId: ws.user.id, name: ws.user.name, src, createdAt: new Date().toISOString() };
        try { await append(item); broadcast(item); ws.send(JSON.stringify({ type: 'ack', id: item.id, seq: item.seq })); } catch { ws.send(JSON.stringify({ type: 'error', error: 'Could not save sticker' })); }
      } else if (msg.type === 'edit') {
        const id = String(msg.id || ''); const text = String(msg.text || '').slice(0, 20_000).trim(); if (!id || !text) return;
        let updated = null;
        try {
          await transformHistory((item) => {
            if (item.id === id && item.userId === ws.user.id && item.type === 'message') { updated = { ...item, text, edited: true, editedAt: new Date().toISOString() }; return updated; }
            return item;
          });
          if (updated) { broadcast(updated); ws.send(JSON.stringify({ type: 'ack', id, edited: true })); }
          else ws.send(JSON.stringify({ type: 'error', error: 'Could not edit: message not found or not yours' }));
        } catch { ws.send(JSON.stringify({ type: 'error', error: 'Edit failed' })); }
      } else if (msg.type === 'remove') {
        const id = String(msg.id || ''); if (!id) return;
        let removedItem = null;
        try {
          await transformHistory((item) => { if (item.id === id && item.userId === ws.user.id) { removedItem = item; return null; } return item; });
          if (removedItem) {
            if (removedItem.type === 'file') await deleteUploads(removedItem.files);
            broadcast({ type: 'removed', id }); ws.send(JSON.stringify({ type: 'ack', id, removed: true }));
          }
          else ws.send(JSON.stringify({ type: 'error', error: 'Could not delete: message not found or not yours' }));
        } catch { ws.send(JSON.stringify({ type: 'error', error: 'Delete failed' })); }
      } else if (msg.type === 'clear') {
        try {
          await transformHistory(() => null);
          const { uploads } = paths();
          let filesRemoved = 0;
          try { for (const name of await fsp.readdir(uploads)) if (/^[a-f0-9-]{36}\.(bin|json)$/i.test(name)) { await fsp.rm(path.join(uploads, name), { force: true }); filesRemoved++; } } catch {}
          broadcast({ type: 'cleared', by: ws.user.name, filesRemoved });
        }
        catch { ws.send(JSON.stringify({ type: 'error', error: 'Clear failed' })); }
      } else if (msg.type === 'typing') broadcast({ type: 'typing', userId: ws.user.id, name: ws.user.name, active: Boolean(msg.active) }, ws);
      else if (msg.type === 'delivered') { broadcast({ type: 'delivered', id: String(msg.id || ''), userId: ws.user.id }, ws); }
    });
    ws.on('close', () => { clients.delete(ws); broadcast({ type: 'presence', users: [...clients.values()] }); });
  });
  const timer = setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25_000);
  wss.on('close', () => clearInterval(timer));
  wss.closeAll = () => { clearInterval(timer); for (const ws of wss.clients) ws.terminate(); };
  return wss;
}
async function main() {
  const { data, uploads } = paths();
  await Promise.all([fsp.mkdir(data, { recursive: true }), fsp.mkdir(uploads, { recursive: true })]);
  const port = await nextPort(process.env.PORT || 3000);
  const secure = process.env.HTTPS === '1';
  const scheme = secure ? 'https' : 'http';
  const primary = primaryLanAddress();
  const qrUrl = `${scheme}://${primary ? primary.address : 'localhost'}:${port}`;
  const app = makeApp({ qrUrl: () => qrUrl });
  const server = secure ? https.createServer(await ensureCertificate(), app) : http.createServer(app);
  startWebSocket(server);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '0.0.0.0', resolve); });
  const addresses = lanAddresses();
  const others = addresses.filter((ip) => !primary || ip !== primary.address).map((ip) => `${scheme}://${ip}:${port}`);
  console.log(`\nOffline LAN Chat is ready${secure ? ' (HTTPS)' : ''}`);
  console.log(`Primary URL (QR points here${primary ? `, interface: ${primary.name}` : ''}):`);
  console.log(`  ${qrUrl}`);
  if (others.length) { console.log('Fallback addresses (also open on same Wi-Fi):'); others.forEach((url) => console.log(`  ${url}`)); }
  if (!primary) console.warn('Warning: no private LAN IPv4 address found; the QR points to localhost. Check the Wi-Fi connection.');
  if (passcode()) console.log('A passcode is required to join.');
  if (secure) console.log(`HTTPS certificate: ${path.join(data, 'https-cert.pem')} (self-signed; see README for Android trust steps)`);
  console.log(`QR page on the laptop browser: ${qrUrl.replace(/^https?:/, 'http:').replace(`:${port}`, `:${port}`)}/qr`);
  console.log('\nScan this QR code from Android:');
  console.log(await qrcode.toString(qrUrl, { type: 'terminal', small: true }));
  try { const bonjour = new Bonjour(); bonjour.publish({ name: 'Offline LAN Chat', type: 'http', port, host: 'chat.local' }); console.log(`mDNS fallback: ${scheme}://chat.local:${port}`); }
  catch (error) { console.warn(`mDNS warning: ${error.message}. IP addresses above still work.`); }
}
if (require.main === module) main().catch((err) => { console.error(err); process.exitCode = 1; });
module.exports = { sanitizeFilename, escapeDisposition, createRateLimiter, makeApp, startWebSocket, primaryLanAddress };
