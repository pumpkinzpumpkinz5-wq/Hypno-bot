// Serves the app and relays live sessions. No dependencies: `node server.js`
// PORT (default 8080) and HOST (default 127.0.0.1; use 0.0.0.0 to let other devices join).
// REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (a Reddit "script" app) turn on "Add from Reddit".
// Rooms live in memory: the host posts its state and files, viewers get the state over
// Server-Sent Events. Everything is gone when the server stops.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const PORT = +process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const MAX_ROOM_BYTES = 1024 ** 3; // uploaded files per room
const MAX_STATE_BYTES = 1024 ** 2;
const ROOM_TTL = 2 * 60 * 60 * 1000; // dropped after 2h without word from the host
const ROOM_NAME = /^[a-z0-9][a-z0-9-]{1,31}$/;
const { REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET } = process.env;
const REDDIT_UA = process.env.REDDIT_USER_AGENT || 'hypp/1.0 (personal slideshow)';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm',
};

// id -> { key, state, stateAt, clients: Set<res>, files: Map<id, { type, buf }>, bytes, touched }
const rooms = new Map();
const newId = bytes => crypto.randomBytes(bytes).toString('hex');

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}
const json = (res, obj) => send(res, 200, JSON.stringify(obj), 'application/json');

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Too big'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const event = room => `data: {"age":${Date.now() - room.stateAt},"state":${room.state}}\n\n`;
const chatEvent = msg => `event: chat\ndata: ${JSON.stringify(msg)}\n\n`;
const CHAT_HISTORY = 50;

function closeRoom(id) {
  const room = rooms.get(id);
  if (!room) return;
  for (const res of room.clients) res.end('event: end\ndata: {}\n\n');
  rooms.delete(id);
}

setInterval(() => {
  for (const [id, room] of rooms) if (Date.now() - room.touched > ROOM_TTL) closeRoom(id);
}, 10 * 60 * 1000).unref();

async function handleLive(req, res, parts, query) {
  const [id, action, fileId] = parts;
  if (id === 'ping' && !action) return send(res, 200, 'ok');
  if (!id && req.method === 'POST') {
    // Optional { name, key }: a named room can be taken back with the key it was given
    const body = String(await readBody(req, 1024));
    const { name, key } = body ? JSON.parse(body) : {};
    let roomId = newId(5);
    if (name) {
      if (!ROOM_NAME.test(name) || name === 'live') return send(res, 400, 'Room names are 2-32 lowercase letters, numbers or dashes.');
      const existing = rooms.get(name);
      if (existing) {
        if (existing.key !== key) return send(res, 409, 'That room name is taken.');
        existing.touched = Date.now();
        return json(res, { id: name, key });
      }
      roomId = name;
    }
    const room = { key: newId(16), state: null, stateAt: 0, clients: new Set(), chat: [], files: new Map(), bytes: 0, touched: Date.now() };
    rooms.set(roomId, room);
    return json(res, { id: roomId, key: room.key });
  }
  const room = rooms.get(id);
  if (!room) return send(res, 404, 'No such live session');
  const isHost = req.headers['x-key'] === room.key;

  if (action === 'events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    if (room.state) res.write(event(room));
    for (const msg of room.chat) res.write(chatEvent(msg));
    res.host = query.get('key') === room.key; // the host listens for chat; not counted as a viewer
    room.clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); room.clients.delete(res); });
    return;
  }
  if (action === 'file' && fileId && req.method === 'GET') {
    const file = room.files.get(fileId);
    if (!file) return send(res, 404, 'No such file');
    res.writeHead(200, { 'content-type': file.type, 'content-length': file.buf.length, 'cache-control': 'private, max-age=86400' });
    return res.end(file.buf);
  }

  if (action === 'chat' && req.method === 'POST') {
    const { name, text } = JSON.parse(await readBody(req, 4096));
    const msg = { name: String(name || '').trim().slice(0, 24) || (isHost ? 'Host' : 'Anon'), text: String(text || '').trim().slice(0, 300) };
    if (!msg.text) return send(res, 400, 'Empty message');
    room.chat.push(msg);
    if (room.chat.length > CHAT_HISTORY) room.chat.shift();
    const out = chatEvent(msg);
    for (const c of room.clients) c.write(out);
    return json(res, {});
  }

  if (!isHost) return send(res, 403, 'Only the host can do that');
  room.touched = Date.now();
  if (!action && req.method === 'DELETE') {
    closeRoom(id);
    return json(res, {});
  }
  if (action === 'state' && req.method === 'POST') {
    // Re-serialized so it's a single line, which SSE needs
    room.state = JSON.stringify(JSON.parse(await readBody(req, MAX_STATE_BYTES)));
    room.stateAt = Date.now();
    const msg = event(room);
    for (const c of room.clients) c.write(msg);
    return json(res, { viewers: [...room.clients].filter(c => !c.host).length });
  }
  if (action === 'file' && !fileId && req.method === 'POST') {
    const buf = await readBody(req, MAX_ROOM_BYTES - room.bytes);
    const fid = newId(8);
    room.files.set(fid, { type: req.headers['content-type'] || 'application/octet-stream', buf });
    room.bytes += buf.length;
    return json(res, { url: `live/${id}/file/${fid}` });
  }
  send(res, 404, 'Not found');
}

// Reddit: app-only sign-in with the server's own app, so nobody has to log in.
// The token is kept until shortly before it expires.
let redditAuth = null; // { token, expires }
async function redditToken() {
  if (redditAuth && redditAuth.expires > Date.now()) return redditAuth.token;
  const r = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + Buffer.from(`${REDDIT_CLIENT_ID}:${REDDIT_CLIENT_SECRET}`).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': REDDIT_UA,
    },
    body: 'grant_type=client_credentials',
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.access_token) {
    throw Object.assign(new Error(`Reddit sign-in failed (HTTP ${r.status}${body.error ? `, ${body.error}` : ''}). Check REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET.`), { status: 502 });
  }
  redditAuth = { token: body.access_token, expires: Date.now() + ((body.expires_in || 3600) - 60) * 1000 };
  return redditAuth.token;
}

async function handleReddit(req, res, parts) {
  if (parts[0] === 'status') return json(res, { configured: !!(REDDIT_CLIENT_ID && REDDIT_CLIENT_SECRET) });
  if (!REDDIT_CLIENT_ID || !REDDIT_CLIENT_SECRET) return send(res, 503, 'Reddit isn\'t set up on the server.');
  const [r, sub, sort] = parts;
  if (r !== 'r' || !/^\w{2,21}$/.test(sub || '') || !['hot', 'top', 'new'].includes(sort)) return send(res, 400, 'Bad subreddit');
  const url = `https://oauth.reddit.com/r/${sub}/${sort}?limit=100&t=all&raw_json=1`;
  const get = async () => fetch(url, { headers: { authorization: `bearer ${await redditToken()}`, 'user-agent': REDDIT_UA } });
  let rr;
  try {
    rr = await get();
    if (rr.status === 401) { // token revoked early: get a new one and try once more
      redditAuth = null;
      rr = await get();
    }
  } catch (e) {
    return send(res, 502, e.status ? e.message : `Couldn't reach Reddit.`);
  }
  if (!rr.ok) {
    return send(res, rr.status === 404 ? 404 : 502, {
      403: 'Reddit refused (private or banned subreddit, or the Reddit app has no API access).',
      404: 'No such subreddit.',
      429: 'Reddit is rate limiting. Try again in a minute.',
    }[rr.status] || `Reddit said HTTP ${rr.status}.`);
  }
  send(res, 200, await rr.text(), 'application/json');
}

// Media from sites that don't give out plain file links: /media?as=audio|video&url=<page link>
// Soundgasm: the page names its .m4a, which is passed through (no setup).
// Pornhub: downloaded with yt-dlp (needs yt-dlp and ffmpeg installed), as mp3 for audio or
// mp4 for video, kept in a temp folder for a while so repeat plays and live viewers are instant.
const MEDIA_DIR = path.join(os.tmpdir(), 'hypp-media');
const MEDIA_TTL = 2 * 60 * 60 * 1000;
const mediaJobs = new Map(); // key -> Promise<file path>
const mediaFiles = new Map(); // key -> { file, at }
const SITE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

setInterval(() => {
  for (const [key, f] of mediaFiles) {
    if (Date.now() - f.at > MEDIA_TTL) {
      mediaFiles.delete(key);
      fs.rm(f.file, { force: true }, () => {});
    }
  }
}, 10 * 60 * 1000).unref();

const httpError = (status, msg) => Object.assign(new Error(msg), { status });

async function pipeRemote(res, url, type) {
  const r = await fetch(url, { headers: { 'user-agent': SITE_UA } }).catch(() => null);
  if (!r?.ok) throw httpError(502, `Couldn't get the audio from soundgasm${r ? ` (HTTP ${r.status})` : ''}.`);
  const headers = { 'content-type': r.headers.get('content-type') || type, 'cache-control': 'private, max-age=3600' };
  if (r.headers.get('content-length')) headers['content-length'] = r.headers.get('content-length');
  res.writeHead(200, headers);
  Readable.fromWeb(r.body).pipe(res);
}

async function soundgasm(res, url) {
  if (new URL(url).hostname === 'media.soundgasm.net') return pipeRemote(res, url, 'audio/mp4');
  const page = await fetch(url, { headers: { 'user-agent': SITE_UA } }).catch(() => null);
  if (!page?.ok) throw httpError(page?.status === 404 ? 404 : 502, page?.status === 404 ? 'That soundgasm page doesn\'t exist.' : 'Couldn\'t reach soundgasm.');
  const m = (await page.text()).match(/(?:m4a|mp3)\s*:\s*["']([^"']+)["']/);
  if (!m) throw httpError(502, 'Couldn\'t find the audio on that soundgasm page.');
  return pipeRemote(res, new URL(m[1], url).href, 'audio/mp4');
}

// Pornhub changes its site often and old yt-dlp versions stop working, so when a download
// fails yt-dlp updates itself (at most once an hour) and the download is tried again.
const run = (cmd, args) => new Promise(resolve => {
  let out = '', stdout = '';
  const p = spawn(cmd, args);
  p.stdout.on('data', d => { out += d; stdout += d; });
  p.stderr.on('data', d => out += d);
  p.on('error', e => resolve({ code: -1, out, stdout, missing: e.code === 'ENOENT' }));
  p.on('close', code => resolve({ code, out, stdout }));
});

let lastUpdate = 0;
async function updateYtdlp() {
  if (Date.now() - lastUpdate < 60 * 60 * 1000) return false;
  lastUpdate = Date.now();
  console.log('Updating yt-dlp...');
  const self = await run('yt-dlp', ['-U']);
  if (self.code === 0 && !/pip|package manager|not supported/i.test(self.out)) return true;
  // Installed with pip (or a package manager that pip can override): update it with pip instead
  for (const [cmd, args] of [['python3', ['-m', 'pip']], ['python', ['-m', 'pip']], ['pip', []]]) {
    const r = await run(cmd, [...args, 'install', '-U', 'yt-dlp']);
    if (r.code === 0) return true;
    if (/externally-managed/i.test(r.out)) {
      const r2 = await run(cmd, [...args, 'install', '-U', '--break-system-packages', 'yt-dlp']);
      if (r2.code === 0) return true;
    }
  }
  console.error('Couldn\'t update yt-dlp automatically. Run "yt-dlp -U" or "pip install -U yt-dlp" yourself.');
  return false;
}

async function ytdlp(url, as, key) {
  try {
    return await ytdlpOnce(url, as, key);
  } catch (e) {
    if (e.status !== 502 || e.ffmpeg || !(await updateYtdlp())) throw e;
    console.log('yt-dlp updated, trying again');
    return ytdlpOnce(url, as, key);
  }
}

function ytdlpOnce(url, as, key) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const out = path.join(MEDIA_DIR, `${key}.%(ext)s`);
    const args = as === 'audio'
      ? ['-f', 'ba/b', '-x', '--audio-format', 'mp3']
      : ['-f', 'b[height<=720]/b', '--remux-video', 'mp4'];
    // -N: fetch several pieces of a streamed (HLS) video at once, which is much faster
    const p = spawn('yt-dlp', ['-q', '--no-warnings', '--no-playlist', '-N', '8', ...args, '-o', out, url]);
    let err = '';
    p.stderr.on('data', d => err += d);
    p.on('error', e => reject(e.code === 'ENOENT'
      ? httpError(501, 'Pornhub links need yt-dlp and ffmpeg installed on the computer running server.js (see the README).')
      : e));
    p.on('close', code => {
      const want = as === 'audio' ? '.mp3' : '.mp4';
      const file = path.join(MEDIA_DIR, key + want);
      if (code === 0 && fs.existsSync(file)) return resolve(file);
      console.error('yt-dlp:', err.trim());
      if (/ffmpeg|ffprobe/i.test(err) && !/^ERROR: \[PornHub\]/m.test(err)) {
        return reject(Object.assign(httpError(502, 'Pornhub links need ffmpeg installed too (see the README).'), { ffmpeg: true }));
      }
      // Show yt-dlp's own reason, e.g. "Video has been removed" or "This video is unavailable in your country"
      const why = (err.match(/^ERROR: (?:\[\w+\] [\w-]+: )?(.+)$/m)?.[1] || '').replace(/;? ?please report this issue.*$/i, '').trim().slice(0, 150).replace(/([^.!?])$/, '$1.');
      reject(httpError(502, `Couldn't get that Pornhub video${why ? `: ${why}` : '.'} If it plays on Pornhub, update yt-dlp (yt-dlp -U).`));
    });
  });
}

// Videos play straight away when Pornhub offers a plain mp4: the server finds its address with
// yt-dlp and passes it through piece by piece (the browser asks for byte ranges as it plays).
// The address only works from the server's own IP, which is why it isn't handed to the browser.
// Videos only offered as a stream (HLS) are downloaded in full first, as before.
const STREAM_TTL = 30 * 60 * 1000;
const streams = new Map(); // key -> Promise<{ url, headers, at } | null>

async function resolveStream(url) {
  const r = await run('yt-dlp', ['-j', '--no-warnings', '--no-playlist',
    '-f', 'b[height<=720][ext=mp4][protocol^=http]/b[ext=mp4][protocol^=http]', url]);
  if (r.missing) throw httpError(501, 'Pornhub links need yt-dlp and ffmpeg installed on the computer running server.js (see the README).');
  if (r.code !== 0) return null; // no plain mp4 (or another problem): the download below reports it
  try {
    const info = JSON.parse(r.stdout.trim().split('\n').pop());
    const f = info.requested_downloads?.[0] || info;
    if (!f.url) return null;
    const headers = {};
    for (const [k, v] of Object.entries(f.http_headers || info.http_headers || {})) {
      if (!/^(accept-encoding|range|host)$/i.test(k)) headers[k] = v;
    }
    return { url: f.url, headers, at: Date.now() };
  } catch {
    return null;
  }
}

function getStream(url, key, fresh) {
  const cached = streams.get(key);
  if (!fresh && cached) return cached;
  const job = resolveStream(url).then(s => {
    if (!s) streams.delete(key);
    return s;
  }, e => { streams.delete(key); throw e; });
  streams.set(key, job);
  setTimeout(() => streams.get(key) === job && streams.delete(key), STREAM_TTL).unref();
  return job;
}

async function proxyStream(req, res, url, key) {
  for (const fresh of [false, true]) {
    const s = await getStream(url, key, fresh);
    if (!s) return false;
    const headers = { ...s.headers };
    if (req.headers.range) headers.Range = req.headers.range;
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const r = await fetch(s.url, { headers, signal: ac.signal }).catch(() => null);
    if (!r || !(r.ok || r.status === 206)) {
      r?.body?.cancel().catch(() => {});
      continue; // the address may have expired: look it up again once
    }
    const out = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
    for (const h of ['content-length', 'content-range']) if (r.headers.get(h)) out[h] = r.headers.get(h);
    res.writeHead(r.status, out);
    if (req.method === 'HEAD') { r.body?.cancel().catch(() => {}); return res.end(), true; }
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
    return true;
  }
  streams.delete(key);
  return false;
}

// Sends a downloaded file, with byte ranges so videos can be scrubbed without loading all of it
function sendFile(req, res, file, type) {
  const size = fs.statSync(file).size;
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; }
    else start = Math.max(0, size - +m[2]);
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['content-length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file, { start, end }).pipe(res);
}

const PORNHUB_HOST = /(^|\.)pornhub(premium)?\.(com|org|net)$/;

async function handleMedia(req, res, query) {
  const url = query.get('url') || '';
  const as = query.get('as') === 'video' ? 'video' : 'audio';
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return send(res, 400, 'Not a link'); }
  if (host === 'soundgasm.net' || host.endsWith('.soundgasm.net')) return soundgasm(res, url);
  if (!PORNHUB_HOST.test(host)) return send(res, 400, 'Only soundgasm and Pornhub links go through here.');

  const key = crypto.createHash('sha1').update(as + ' ' + url).digest('hex').slice(0, 16);
  let file = mediaFiles.get(key)?.file;
  if (as === 'video' && (!file || !fs.existsSync(file)) && await proxyStream(req, res, url, key)) return;
  if (!file || !fs.existsSync(file)) {
    if (!mediaJobs.has(key)) mediaJobs.set(key, ytdlp(url, as, key).finally(() => mediaJobs.delete(key)));
    file = await mediaJobs.get(key);
    mediaFiles.set(key, { file, at: Date.now() });
  }
  mediaFiles.get(key).at = Date.now();
  sendFile(req, res, file, as === 'audio' ? 'audio/mpeg' : 'video/mp4');
}

// Short share links: the app posts a packed setup and gets back an id; /s/<id> opens it.
// Saved as files in DATA_DIR. On Railway, add a Volume mounted at /data so they survive
// redeploys (it's used automatically when it exists); otherwise they're kept in .data here.
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(ROOT, '.data'));
const SHARE_DIR = path.join(DATA_DIR, 'shares');
const SHARE_ID = /^[\w-]{6,16}$/;
fs.mkdirSync(SHARE_DIR, { recursive: true });

async function handleShare(req, res, parts) {
  const [id] = parts;
  if (!id && req.method === 'POST') {
    const body = String(await readBody(req, MAX_STATE_BYTES)).trim();
    if (!/^[\w-]+$/.test(body)) return send(res, 400, 'Bad setup');
    // Named after its contents, so sharing the same setup twice gives the same link
    const sid = crypto.createHash('sha256').update(body).digest('base64url').slice(0, 8);
    await fs.promises.writeFile(path.join(SHARE_DIR, sid), body);
    return json(res, { id: sid });
  }
  if (!SHARE_ID.test(id || '') || req.method !== 'GET') return send(res, 404, 'Not found');
  fs.readFile(path.join(SHARE_DIR, id), 'utf8', (err, text) => {
    if (err) return send(res, 404, 'That share link has expired or never existed.');
    send(res, 200, text);
  });
}

function serveStatic(req, res, urlPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  // "/" and room links like "/my-room" (one segment, no dot) get the app
  const rel = /^\/[^/.]*$/.test(urlPath) ? '/index.html' : decodeURIComponent(urlPath);
  const file = path.join(ROOT, rel);
  // Stay inside the app folder and skip dot files (.git etc.)
  if (!file.startsWith(ROOT + path.sep) || rel.split('/').some(p => p.startsWith('.'))) return send(res, 404, 'Not found');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

http.createServer(async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    const parts = pathname.split('/').filter(Boolean);
    if (parts[0] === 'live') await handleLive(req, res, parts.slice(1), searchParams);
    else if (parts[0] === 'reddit') await handleReddit(req, res, parts.slice(1));
    else if (parts[0] === 'share') await handleShare(req, res, parts.slice(1));
    else if (parts[0] === 's' && parts.length === 2 && SHARE_ID.test(parts[1])) {
      res.writeHead(302, { location: `/?s=${parts[1]}`, 'cache-control': 'no-store' });
      res.end();
    }
    else if (parts[0] === 'media' && parts.length === 1 && /^(GET|HEAD)$/.test(req.method)) await handleMedia(req, res, searchParams);
    else serveStatic(req, res, pathname);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 400, e.status ? e.message : 'Bad request');
  }
}).listen(PORT, HOST, () => console.log(`Hypp running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
