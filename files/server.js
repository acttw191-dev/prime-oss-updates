// Local server: UI, control website (/admin), config sync, TMDB proxy, signed OTA updater.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const DATA = process.env.PRIMEOSS_DATA || path.join(__dirname, 'data');
const PORT = +process.env.PORT || 7777;
const TMDB_BASE = process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const SHELL_VERSION = require('./package.json').version;
const PUBKEY = process.env.PRIMEOSS_PUBKEY_FILE ? fs.readFileSync(process.env.PRIMEOSS_PUBKEY_FILE) : fs.readFileSync(path.join(__dirname, 'updater-pubkey.pem'));
fs.mkdirSync(DATA, { recursive: true });
const CFG_FILE = path.join(DATA, 'config.json'), OVR = path.join(DATA, 'overrides'), CONTENT_FILE = path.join(DATA, 'content.json');
const types = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.m3u':'text/plain', '.png':'image/png', '.json':'application/json' };

const defaults = () => ({ rev: 1, providers: [{ id:'nuviocat', kind:'addon', name:'Nuvio Catalog', url:'https://catalog.nuvio.tv/manifest.json', on:true, maxCats:10 },
  { id:'cinemeta', kind:'addon', name:'Cinemeta', url:'https://v3-cinemeta.strem.io/manifest.json', on:true },
  { id:'opensubs', kind:'addon', name:'OpenSubtitles v3', url:'https://opensubtitles-v3.strem.io/manifest.json', on:true }], tmdbKey:'', updateUrl:'', remote:false, pin:'' });
let cfg; try { cfg = { ...defaults(), ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) }; } catch { cfg = { ...defaults(), seeded: 3 }; }
// one-time: make sure built-in default addons exist for configs created by older versions (user removals stick afterwards)
if (!cfg.seeded) { if (!cfg.providers.some(p => p.id === 'opensubs' || /opensubtitles/i.test(p.url||''))) cfg.providers.push({ id:'opensubs', kind:'addon', name:'OpenSubtitles v3', url:'https://opensubtitles-v3.strem.io/manifest.json', on:true }); cfg.seeded = 2; } if (cfg.seeded < 3) { if (!cfg.providers.some(p => p.id === 'nuviocat' || /catalog\.nuvio\.tv/i.test(p.url||''))) cfg.providers.unshift({ id:'nuviocat', kind:'addon', name:'Nuvio Catalog', url:'https://catalog.nuvio.tv/manifest.json', on:true, maxCats:10 }); cfg.seeded = 3; } if (cfg.seeded === 3 || true) { try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 1)); } catch {} }
const saveCfg = () => { cfg.rev++; fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 1)); };
const PROG_FILE = path.join(DATA, 'progress.json');
let prog = {}; try { prog = JSON.parse(fs.readFileSync(PROG_FILE, 'utf8')); } catch {}
const saveProg = () => { const keys = Object.keys(prog); if (keys.length > 400) keys.sort((a, b) => prog[a].updated - prog[b].updated).slice(0, keys.length - 400).forEach(k => delete prog[k]); fs.writeFileSync(PROG_FILE, JSON.stringify(prog)); };
const contentVersion = () => { try { return JSON.parse(fs.readFileSync(CONTENT_FILE, 'utf8')).version; } catch { return SHELL_VERSION; } };
const cmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i]||0) !== (y[i]||0)) return (x[i]||0) > (y[i]||0) ? 1 : -1; } return 0; };

const EPG = new Map();
const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function authorized(req, u) {
  if (isLocal(req)) return true;
  if (!cfg.remote || !cfg.pin) return false;
  const ck = (req.headers.cookie || '').match(/pin=(\d+)/);
  return (req.headers['x-pin'] || u.searchParams.get('pin') || (ck && ck[1])) === cfg.pin;
}
const lanIPs = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
const send = (res, code, obj) => { res.writeHead(code, { 'content-type':'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(ok => { let b = ''; req.on('data', c => { b += c; if (b.length > 20e6) req.destroy(); }); req.on('end', () => ok(b)); });
const publicCfg = (req) => { const c = { ...cfg, tmdbKeySet: !!cfg.tmdbKey }; if (!isLocal(req)) delete c.tmdbKey; return c; };

function normalize() {
  const has = cfg.providers.find(p => p.kind === 'tmdb');
  if (cfg.tmdbKey && !has) cfg.providers.push({ id:'tmdb', kind:'tmdb', name:'TMDB', url:'tmdb', on:true });
  if (!cfg.tmdbKey && has) cfg.providers = cfg.providers.filter(p => p.kind !== 'tmdb');
}

/* ---------- OTA updater (signed): check -> download in the background (staged) -> apply on restart ---------- */
const STAGE = path.join(DATA, 'staged');
const DEFAULT_FEED = (() => { try { return process.env.PRIMEOSS_FEED || fs.readFileSync(path.join(__dirname, 'feed-url.txt'), 'utf8').trim(); } catch { return ''; } })();
const feedUrl = () => cfg.updateUrl || DEFAULT_FEED;
function stagedInfo() { try { const m = JSON.parse(fs.readFileSync(path.join(STAGE, 'manifest.json'), 'utf8')); return m.complete ? m : null; } catch { return null; } }
function commitStaged() {   // move a fully downloaded + verified update into place
  const m = stagedInfo(); if (!m) return null;
  for (const f of m.files) { const src = path.join(STAGE, 'files', f), dst = path.join(OVR, f); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst + '.tmp'); fs.renameSync(dst + '.tmp', dst); }
  fs.writeFileSync(CONTENT_FILE, JSON.stringify({ version: m.version })); fs.rmSync(STAGE, { recursive: true, force: true });
  return m.version;
}
try { const m = stagedInfo(); if (m && cmp(m.version, contentVersion()) > 0) commitStaged(); else if (m) fs.rmSync(STAGE, { recursive: true, force: true }); } catch {}   // staged update from last run: apply it now (this is the "on restart" part)
async function checkUpdate() {
  const feed = feedUrl(); if (!feed) throw new Error('No update feed set');
  const r = await fetch(feed, { redirect: 'follow', signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('Feed HTTP ' + r.status);
  const j = await r.json();
  const body = { version: j.version, notes: j.notes, minShell: j.minShell, files: (j.files || []).map(f => ({ path: f.path, sha256: f.sha256, url: f.url })) };
  const ok = crypto.verify(null, Buffer.from(JSON.stringify(body)), crypto.createPublicKey(PUBKEY), Buffer.from(String(j.sig || ''), 'base64'));
  if (!ok) throw new Error('Update signature is invalid. Refusing it.');
  const st = stagedInfo();
  return { ...body, feed, newer: cmp(j.version, contentVersion()) > 0, needsReinstall: cmp(SHELL_VERSION, j.minShell || '0.0.0') < 0, staged: !!(st && st.version === j.version) };
}
let dlBusy = null;
async function downloadUpdate() {   // fetch + verify every file into the staging folder; nothing is changed in the running app
  if (dlBusy) return dlBusy;
  return dlBusy = (async () => { try {
    const u = await checkUpdate();
    if (u.needsReinstall) throw new Error('This update needs the new full download (version ' + u.minShell + '+).');
    if (!u.newer) return { version: u.version, staged: false, newer: false };
    if (u.staged) return { version: u.version, staged: true, newer: true };
    fs.rmSync(STAGE, { recursive: true, force: true }); fs.mkdirSync(path.join(STAGE, 'files'), { recursive: true });
    const names = [];
    for (const f of u.files) {
      if (!/^[\w][\w./-]*$/.test(f.path) || f.path.includes('..') || !/\.(js|css|html|svg|png|m3u|json)$/.test(f.path)) throw new Error('Bad path in update: ' + f.path);
      const r = await fetch(new URL(f.url, u.feed), { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error('Download failed: ' + f.path + ' (HTTP ' + r.status + ')');
      const buf = Buffer.from(await r.arrayBuffer());
      const hx = b => crypto.createHash('sha256').update(b).digest('hex'); let out = buf;
      if (hx(out) !== f.sha256) { const t = buf.length && buf[buf.length - 1] === 10 ? buf.subarray(0, buf.length - (buf[buf.length - 2] === 13 ? 2 : 1)) : null;   // some hosts / web editors add one trailing newline
        if (t && hx(t) === f.sha256) out = t; else throw new Error('Checksum mismatch: ' + f.path); }
      const dst = path.join(STAGE, 'files', f.path); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, out); names.push(f.path);
    }
    fs.writeFileSync(path.join(STAGE, 'manifest.json'), JSON.stringify({ version: u.version, notes: u.notes, files: names, complete: true }));
    return { version: u.version, staged: true, newer: true, files: names.length };
  } catch (e) { fs.rmSync(STAGE, { recursive: true, force: true }); throw e; } finally { dlBusy = null; } })();
}
async function applyUpdate() {
  if (!stagedInfo()) { const d = await downloadUpdate(); if (!d.staged) return { version: d.version, applied: false }; }
  const v = commitStaged(); return { version: v, applied: !!v, needsRestart: true };
}

function serveStatic(u, res) {
  const rel = decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname === '/admin' ? '/admin.html' : u.pathname).replace(/^\/+/, '');
  const roots = cmp(SHELL_VERSION, contentVersion()) > 0 ? [path.join(__dirname, 'public')] : [OVR, path.join(__dirname, 'public')]; // a newer installed app wins over old OTA files
  for (const root of roots) {
    const p = path.join(root, rel); if (!p.startsWith(root)) continue;
    try { if (fs.statSync(p).isFile()) { res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache' }); return fs.createReadStream(p).pipe(res); } } catch {}
  }
  res.writeHead(404); res.end('not found');
}

async function handler(req, res) {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname.startsWith('/api/')) {
    if (!authorized(req, u)) return send(res, 403, { error: 'locked', pinRequired: !isLocal(req) && cfg.remote });
    if (u.searchParams.get('pin') && !isLocal(req)) res.setHeader('set-cookie', 'pin=' + cfg.pin + '; Path=/; HttpOnly');
    try {
      if (u.pathname === '/api/config' && req.method === 'GET') return send(res, 200, publicCfg(req));
      if (u.pathname === '/api/config' && req.method === 'PUT') {
        const b = JSON.parse(await readBody(req));
        for (const k of ['providers', 'tmdbKey', 'updateUrl', 'remote', 'pin']) if (b[k] !== undefined) cfg[k] = b[k];
        if (cfg.remote && !cfg.pin) cfg.pin = String(crypto.randomInt(100000, 999999));
        cfg.providers = (cfg.providers || []).map(p => { const { manifest, ...rest } = p; return rest; });
        normalize(); saveCfg(); return send(res, 200, publicCfg(req));
      }
      if (u.pathname === '/api/progress' && req.method === 'GET') return send(res, 200, prog);
      if (u.pathname === '/api/progress' && req.method === 'PUT') { const b = JSON.parse(await readBody(req)); if (!b.key) return send(res, 400, { error: 'key' }); prog[b.key] = { ...b.entry, updated: Date.now() }; saveProg(); return send(res, 200, { ok: true }); }
      if (u.pathname === '/api/progress' && req.method === 'DELETE') { delete prog[u.searchParams.get('key')]; saveProg(); return send(res, 200, { ok: true }); }
      if (u.pathname === '/api/rev') return send(res, 200, { rev: cfg.rev });
      if (u.pathname === '/api/status') return send(res, 200, { shell: SHELL_VERSION, content: contentVersion(), feed: !!feedUrl(), staged: (stagedInfo() || {}).version || null, lan: lanIPs().map(ip => `http://${ip}:${PORT}/admin`), remote: cfg.remote, pin: isLocal(req) ? cfg.pin : undefined, port: PORT });
      if (u.pathname === '/api/update/check') return send(res, 200, await checkUpdate());
      if (u.pathname === '/api/update/download' && req.method === 'POST') return send(res, 200, await downloadUpdate());
      if (u.pathname === '/api/open' && req.method === 'POST') { if (!isLocal(req)) return send(res, 403, { error: 'local only' }); const b = JSON.parse(await readBody(req) || '{}');   // open a link in the user's default browser (allow-listed hosts only)
        let ok = false; try { const t = new URL(b.url); if (t.protocol === 'https:' && ['wa.me', 'api.whatsapp.com'].includes(t.hostname)) { const { shell } = require('electron'); if (shell) { await shell.openExternal(t.href); ok = true; } } } catch {}
        return send(res, 200, { ok }); }
      if (u.pathname === '/api/restart' && req.method === 'POST') { if (typeof global.PRIMEOSS_RESTART !== 'function') return send(res, 200, { restarted: false }); send(res, 200, { restarted: true }); return setTimeout(() => global.PRIMEOSS_RESTART(), 300); }
      if (u.pathname === '/api/update/apply' && req.method === 'POST') return send(res, 200, await applyUpdate());
      if (u.pathname === '/api/tmdb') {
        if (!cfg.tmdbKey) return send(res, 400, { error: 'No TMDB key set' });
        const p = u.searchParams.get('p') || ''; if (!/^\/[a-z0-9/_-]+$/i.test(p)) return send(res, 400, { error: 'bad path' });
        const url = new URL(TMDB_BASE + p); new URLSearchParams(u.searchParams.get('q') || '').forEach((v, k) => url.searchParams.set(k, v));
        const headers = {}; if (cfg.tmdbKey.startsWith('eyJ')) headers.authorization = 'Bearer ' + cfg.tmdbKey; else url.searchParams.set('api_key', cfg.tmdbKey);
        const r = await fetch(url, { headers }); res.writeHead(r.status, { 'content-type': 'application/json' }); return res.end(await r.text());
      }
      if (u.pathname === '/api/proxy') {
        const target = u.searchParams.get('url');
        if (!/^https?:\/\//i.test(target || '')) return send(res, 400, { error: 'bad url' });
        const headers = { 'user-agent': UA_CHROME }; if (req.headers.range) headers.range = req.headers.range;
        const ac = new AbortController(), killT = setTimeout(() => ac.abort(), 40000); res.on('close', () => ac.abort());
        let r = await fetch(target, { headers, redirect: 'follow', signal: ac.signal });
        for (const ua of [UA_VLC, 'IPTVSmartersPro', 'okhttp/4.12.0']) { if (![401, 403, 406, 458].includes(r.status)) break; r.body && r.body.cancel().catch(() => {}); r = await fetch(target, { headers: { ...headers, 'user-agent': ua }, redirect: 'follow', signal: ac.signal }); }
        clearTimeout(killT);
        const out = { 'access-control-allow-origin': '*' };
        for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers.get(h) && !(h === 'content-length' && r.headers.get('content-encoding'))) out[h] = r.headers.get(h); // fetch() already decompresses: the compressed length would cut the reply short
        res.writeHead(r.status, out); if (!r.body) return res.end();
        const reader = r.body.getReader(); req.on('close', () => reader.cancel().catch(() => {}));
        for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(value)) await new Promise(k => res.once('drain', k)); }
        return res.end();
      }
      if (u.pathname === '/api/epg') {   // XMLTV -> { channelId: [[startSec, endSec, title], ...] } (now + next few), cached 30 min
        const src = u.searchParams.get('url'); if (!/^https?:\/\//i.test(src || '')) return send(res, 400, { error: 'bad url' });
        const hit = EPG.get(src); if (hit && Date.now() - hit.at < 30 * 60e3) return send(res, 200, hit.data);
        const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 45000);
        try {
          const r = await fetch(src, { headers: { 'user-agent': UA_CHROME }, signal: ac.signal, redirect: 'follow' });
          if (!r.ok) return send(res, 502, { error: 'EPG HTTP ' + r.status });
          let buf = Buffer.from(await r.arrayBuffer()); if (buf[0] === 0x1f && buf[1] === 0x8b) buf = require('zlib').gunzipSync(buf);
          const xml = buf.toString('utf8'), data = {}, now = Date.now() / 1000;
          const ts = v => { const m = String(v).match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*([+-]\d{4})?/); if (!m) return 0; const t = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 1000; const o = m[7] ? (m[7][0] === '-' ? -1 : 1) * (+m[7].slice(1, 3) * 3600 + +m[7].slice(3) * 60) : 0; return t - o; };
          const un = x => x.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
          const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g; let m;
          while ((m = re.exec(xml))) {
            const a = m[1], st = ts((a.match(/start="([^"]+)"/) || [])[1]), en = ts((a.match(/stop="([^"]+)"/) || [])[1]), ch = (a.match(/channel="([^"]*)"/) || [])[1];
            if (!ch || !en || en < now || st > now + 12 * 3600) continue;
            const t = (m[2].match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]; if (!t) continue;
            (data[ch] = data[ch] || []).push([st, en, un(t)]);
          }
          for (const k in data) data[k] = data[k].sort((x, y) => x[0] - y[0]).slice(0, 4);
          EPG.set(src, { at: Date.now(), data }); return send(res, 200, data);
        } catch (e) { return send(res, 502, { error: String(e.message || e) }); } finally { clearTimeout(tm); }
      }
      if (u.pathname === '/api/caps') return send(res, 200, { ffmpeg: !!FF, torrent: !!TENGINE });
      if (u.pathname === '/api/torrent/info' || u.pathname === '/api/torrent/stream' || u.pathname === '/api/torrent/status') return torrentProxy(req, res, u);
      if (u.pathname === '/api/sniff') return send(res, 200, await sniff(u.searchParams.get('url'), decH(u.searchParams.get('h'))));
      if (u.pathname === '/api/probe') return send(res, 200, await ffprobe(u.searchParams.get('url'), decH(u.searchParams.get('h')), u.searchParams.get('ua')));
      if (u.pathname === '/api/stream') return streamProxy(req, res, u);
      if (u.pathname === '/api/transcode') return transcode(req, res, u);
      return send(res, 404, { error: 'unknown api' });
    } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
  }
  if (!isLocal(req) && (!cfg.remote || !(u.pathname === '/admin' || u.pathname === '/admin.html' || /\.(css|js)$/.test(u.pathname)))) { res.writeHead(403); return res.end('Remote access is off'); }
  serveStatic(u, res);
}

/* ---------- playback helpers: sniff, proxy with headers, probe, ffmpeg compatibility mode ---------- */
const { spawn } = require('child_process');
const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', UA_VLC = 'VLC/3.0.20 LibVLC/3.0.20';
const FF = [process.env.PRIMEOSS_FFMPEG, process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg.exe'), path.join(__dirname, 'ffmpeg.exe'), path.join(__dirname, 'vendor-bin', 'ffmpeg.exe')].filter(Boolean).find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
const decH = s => { try { return s ? JSON.parse(Buffer.from(s, 'base64url').toString()) : {}; } catch { return {}; } };
const okUrl = t => /^https?:\/\//i.test(t || '');
const reqH = (h, ua) => ({ 'user-agent': ua || UA_CHROME, ...Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [String(k).toLowerCase(), String(v)])) });
function kindOf(b, ct, url) {
  const s = b.toString('latin1', 0, 64).replace(/^\uFEFF|^\xEF\xBB\xBF/, '').trimStart();
  if (s.startsWith('#EXTM3U') || /mpegurl/i.test(ct)) return 'hls';
  if (b.length > 188 && b[0] === 0x47 && b[188] === 0x47 || (b.length <= 188 && b[0] === 0x47 && b.length > 0 && /mp2t|mpeg/i.test(ct))) return 'ts';
  if (b.length > 8 && b.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'mkv';
  if (s.startsWith('<') || /text\/html/i.test(ct)) return 'html';
  if (s.startsWith('{') || s.startsWith('[')) return 'json';
  if (s.startsWith('RIFF')) return 'avi';
  if (s.startsWith('FLV')) return 'flv';
  if (/\.m3u8(\?|$)/i.test(url)) return 'hls';
  if (/\.ts(\?|$)/i.test(url)) return 'ts';
  return /^video\/mp4/i.test(ct) ? 'mp4' : /webm|matroska/i.test(ct) ? 'mkv' : 'unknown';
}
async function sniff(url, hdr) {
  if (!okUrl(url)) return { status: 0, error: 'not an http(s) link' };
  let last = { status: 0, error: 'failed' };
  for (const [ua, rng] of [[UA_CHROME, true], [UA_VLC, true], [UA_CHROME, false]]) {
    if (!rng && last.status) continue; if (last.error && /timeout|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(last.error)) break; // only retry without Range after a transport error
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 5000);
    try {
      const r = await fetch(url, { headers: { ...reqH(hdr, ua), ...(rng ? { range: 'bytes=0-4095' } : {}) }, redirect: 'follow', signal: ac.signal });
      let buf = Buffer.alloc(0);
      if (r.body && r.status < 400) { const rd = r.body.getReader(); while (buf.length < 1024) { const { done, value } = await rd.read(); if (done) break; buf = Buffer.concat([buf, Buffer.from(value)]); } rd.cancel().catch(() => {}); } else if (r.body) r.body.cancel().catch(() => {});
      clearTimeout(t);
      last = { status: r.status, ctype: r.headers.get('content-type') || '', final: r.url, ua: ua === UA_VLC ? 'vlc' : 'chrome', kind: kindOf(buf, r.headers.get('content-type') || '', r.url), len: r.headers.get('content-range') || r.headers.get('content-length') || '' };
      if ([401, 403, 406, 400].includes(r.status) && ua === UA_CHROME) continue;
      return last;
    } catch (e) { clearTimeout(t); last = { status: 0, error: e.name === 'AbortError' ? 'timeout' : String((e.cause && (e.cause.code || e.cause.message)) || e.message) }; }
  }
  return last;
}
/* ---------- torrent streaming: a separate engine process (WebTorrent) started on first use; this server only relays its answers ---------- */
const TENGINE = [process.resourcesPath && path.join(process.resourcesPath, 'torrent', 'engine.mjs'), path.join(__dirname, 'torrent', 'engine.mjs')].filter(Boolean).find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
let tProc = null, tPort = null;
function torrentEngine() {
  if (tPort) return tPort;
  return tPort = new Promise((ok, no) => {
    let done = false; const fail = e => { if (done) return; done = true; tPort = null; tProc = null; no(e); };
    try { tProc = require('child_process').spawn(process.execPath, [TENGINE], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PRIMEOSS_TMP: path.join(DATA, 'torrent-tmp') }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); } catch (e) { return fail(e); }
    let buf = ''; tProc.stdout.on('data', d => { buf += d; const m = /PORT (\d+)/.exec(buf); if (m && !done) { done = true; ok(+m[1]); } });
    tProc.on('error', fail); tProc.on('exit', () => { tProc = null; tPort = null; fail(new Error('torrent engine stopped')); });
    setTimeout(() => fail(new Error('torrent engine did not start')), 15000);
  });
}
process.on('exit', () => { try { tProc && tProc.kill(); } catch {} });
async function torrentProxy(req, res, u) {
  if (!TENGINE) return send(res, 501, { error: 'torrent engine not available in this build' });
  let port; try { port = await torrentEngine(); } catch (e) { return send(res, 502, { error: String(e.message || e) }); }
  const kind = u.pathname.endsWith('/info') ? 'info' : u.pathname.endsWith('/status') ? 'status' : 'stream', headers = {}; if (req.headers.range) headers.range = req.headers.range;
  const pr = http.request({ host: '127.0.0.1', port, path: '/' + kind + u.search, method: req.method, headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  pr.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'torrent engine not reachable' }); else try { res.end(); } catch {} });
  res.on('close', () => pr.destroy()); pr.end();
}
function uaOf(s) { return s === 'vlc' ? UA_VLC : (s && s.length > 6 ? s : UA_CHROME); }
async function streamProxy(req, res, u) {
  const target = u.searchParams.get('url'); if (!okUrl(target)) return send(res, 400, { error: 'bad url' });
  const h = u.searchParams.get('h') || '', uaq = u.searchParams.get('ua') || '', force = u.searchParams.get('k') === 'hls', hdr = decH(h);
  const headers = reqH(hdr, uaOf(uaq)); if (req.headers.range) headers.range = req.headers.range;
  const ac = new AbortController(); req.on('close', () => ac.abort());
  let r; try { r = await fetch(target, { headers, redirect: 'follow', signal: ac.signal }); } catch (e) { return send(res, 502, { error: String((e.cause && e.cause.code) || e.message) }); }
  const ct = r.headers.get('content-type') || '';
  const self = (x, k) => '/api/stream?url=' + encodeURIComponent(x) + (h ? '&h=' + h : '') + (uaq ? '&ua=' + encodeURIComponent(uaq) : '') + (k ? '&k=' + k : '');
  if (r.status < 400 && (force || /mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(r.url))) {
    const text = await r.text();
    if (/^\s*#EXTM3U/.test(text)) {
      const baseUrl = r.url, abs = x => { try { return new URL(x, baseUrl).href; } catch { return x; } };
      const out = text.split(/\r?\n/).map(l => { if (!l.trim()) return l; if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (_, x) => 'URI="' + self(abs(x), /\.m3u8/i.test(x) ? 'hls' : '') + '"'); const a = abs(l.trim()); return self(a, /\.m3u8(\?|$)/i.test(a) ? 'hls' : ''); }).join('\n');
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(out);
    }
    res.writeHead(r.status, { 'content-type': ct || 'text/plain', 'access-control-allow-origin': '*' }); return res.end(text);
  }
  const out = { 'access-control-allow-origin': '*' };
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) out[k] = r.headers.get(k);
  res.writeHead(r.status, out); if (!r.body) return res.end();
  const reader = r.body.getReader();
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(value)) await new Promise(k => res.once('drain', k)); } } catch {}
  return res.end();
}
const ffHeaders = (hdr, ua) => { const a = ['-user_agent', ua]; const hs = Object.entries(hdr || {}).filter(([k]) => k.toLowerCase() !== 'user-agent').map(([k, v]) => k + ': ' + v + '\r\n').join(''); if (hs) a.push('-headers', hs); return a; };
function ffprobe(url, hdr, uaq) {
  return new Promise(ok => {
    if (!FF) return ok({ noffmpeg: true }); if (!okUrl(url)) return ok({ error: 'not an http(s) link' });
    const p = spawn(FF, ['-hide_banner', ...ffHeaders(hdr, uaOf(uaq)), '-i', url], { windowsHide: true }); let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 30000) p.kill(); }); p.on('error', () => ok({ noffmpeg: true })); lowPrio(p);
    const t = setTimeout(() => p.kill(), 15000);
    p.on('close', () => { clearTimeout(t);
      const dm = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/), vm = err.match(/Stream #\S+.*?Video:\s*([a-z0-9_]+)([^\n]*)/i), am = err.match(/Stream #\S+.*?Audio:\s*([a-z0-9_]+)/i);
      const em = err.match(/Server returned (\d{3}[^\n]*)/) || err.match(/(Invalid data found[^\n]*|Connection refused|Connection timed out|Could not resolve[^\n]*|Name or service not known|Protocol not found|Server error[^\n]*)/);
      ok({ duration: dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]) : 0, v: vm ? vm[1].toLowerCase() : '', v10: vm ? /10le|10be|p10|High 10|Main 10/i.test(vm[0]) : false, a: am ? am[1].toLowerCase() : '', error: em ? em[1] || em[0] : '' }); });
  });
}
const OS = require('os'), CORES = (OS.cpus() || []).length || 4, FFTHREADS = Math.max(2, Math.min(4, Math.floor(CORES / 2)));
const lowPrio = p => { try { OS.setPriority(p.pid, OS.constants.priority.PRIORITY_BELOW_NORMAL); } catch {} };   // ffmpeg runs behind the rest of Windows so the PC stays usable
let activeTc = null, nvBad = false;   // nvBad: the NVENC encoder failed once on this PC, use the CPU encoder from then on
   // only one conversion at a time: a new one (seek, next source) stops the old one first
function transcode(req, res, u) {
  const target = u.searchParams.get('url'); if (!okUrl(target)) return send(res, 400, { error: 'bad url' });
  if (!FF) return send(res, 501, { error: 'ffmpeg not available' });
  const hdr = decH(u.searchParams.get('h')), ss = Math.max(0, +u.searchParams.get('ss') || 0), copy = u.searchParams.get('vc') === 'copy';
  const buildArgs = hw => {
    const a = ['-hide_banner', '-loglevel', 'error', ...ffHeaders(hdr, uaOf(u.searchParams.get('ua'))), '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4'];
    if (hw) a.push('-hwaccel', 'auto'); // hardware decode when the machine has it; retried without on failure below
    if (ss > 0) a.push('-ss', String(ss));
    a.push('-threads', String(FFTHREADS), '-i', target, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn');
    if (copy) a.push('-c:v', 'copy', '-avoid_negative_ts', 'make_zero'); else if (hw && !nvBad) a.push('-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-rc', 'vbr', '-cq', '27', '-b:v', '0', '-maxrate', '6M', '-bufsize', '12M', '-g', '48', '-pix_fmt', 'yuv420p', '-vf', "scale='min(1280,iw)':-2");   // NVIDIA encoder: almost no CPU
  else a.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-maxrate', '5M', '-bufsize', '10M', '-threads', String(FFTHREADS), '-pix_fmt', 'yuv420p', '-vf', "scale='min(1280,iw)':-2");   // light on CPU: ultrafast, 720p-class size; 4K/HEVC sources were pegging the whole PC
    a.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1');
    return a;
  };
  let p = null, sent = false, retried = false, err = '';
  res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  const kill = () => { try { p && p.kill('SIGKILL'); } catch {} }; res.on('close', kill); req.on('close', kill);
  if (activeTc) try { activeTc(); } catch {} activeTc = kill;
  const run = hw => {
    err = ''; p = spawn(FF, buildArgs(hw && !copy), { windowsHide: true }); lowPrio(p);
    p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-4000); });
    p.stdout.once('data', () => { sent = true; });
    p.stdout.pipe(res, { end: false });
    const again = () => hw && !copy && !sent && !retried && (nvBad = true); // GPU path failed before producing anything: retry silently on CPU
    p.on('close', () => { if (again()) { retried = true; return run(false); } if (!sent) console.error('ffmpeg:', err.trim().split('\n').slice(-2).join(' | ')); try { res.end(); } catch {} });
    p.on('error', () => { if (again()) { retried = true; return run(false); } try { res.end(); } catch {} });
  };
  run(true);
}

function start(port = PORT) {
  const srv = http.createServer((q, s) => handler(q, s).catch(e => { s.writeHead(500); s.end(String(e)); }));
  return new Promise((ok, no) => { srv.once('error', no); srv.listen(port, cfg.remote ? '0.0.0.0' : '127.0.0.1', () => ok(srv)); });
}
module.exports = { start };
if (require.main === module) start().then(() => console.log('Prime OSS running at http://127.0.0.1:' + PORT));
