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
const publicCfg = (req) => { const c = { ...cfg, tmdbKeySet: !!cfg.tmdbKey }; delete c.act; delete c.device; delete c.actFail; if (!isLocal(req)) delete c.tmdbKey; return c; };

function normalize() {
  const has = cfg.providers.find(p => p.kind === 'tmdb');
  if (cfg.tmdbKey && !has) cfg.providers.push({ id:'tmdb', kind:'tmdb', name:'TMDB', url:'tmdb', on:true });
  if (!cfg.tmdbKey && has) cfg.providers = cfg.providers.filter(p => p.kind !== 'tmdb');
}

/* ---------- OTA updater (signed): check -> download in the background (staged) -> apply on restart ---------- */
const STAGE = path.join(DATA, 'staged');
const DEFAULT_FEED = (() => { try { return process.env.PRIMEOSS_FEED || fs.readFileSync(path.join(__dirname, 'feed-url.txt'), 'utf8').trim(); } catch { return ''; } })();
const LEGACY_FEED = 'https://acttw191-dev.github.io/prime-oss-updates/update.json';   // old public feed: only a fallback while the private one is not reachable, removed later
const feedUrl = () => cfg.updateUrl || DEFAULT_FEED;
const feedToken = () => { if (cfg.act && cfg.act.code && !cfg.act.revoked) return cfg.act.code; if (process.env.PRIMEOSS_FEED_TOKEN) return process.env.PRIMEOSS_FEED_TOKEN.trim(); for (const d of [DATA, process.resourcesPath, path.dirname(process.execPath || ''), __dirname]) { if (!d) continue; try { const t = fs.readFileSync(path.join(d, 'feed-token.txt'), 'utf8').trim(); if (t) return t; } catch {} } return ''; };   // read-only access key for the private feed, never part of the updates themselves
const sameOrigin = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
async function feedFetch(url, feed, ms) {   // the key is only sent to the feed's own host, never anywhere else
  const tok = feedToken(), h = {}; if (tok && sameOrigin(url, feed)) h.authorization = 'Bearer ' + encodeURIComponent(tok);
  return fetch(url, { headers: h, redirect: 'follow', signal: AbortSignal.timeout(ms) });
}
function stagedInfo() { try { const m = JSON.parse(fs.readFileSync(path.join(STAGE, 'manifest.json'), 'utf8')); return m.complete ? m : null; } catch { return null; } }
function commitStaged() {   // move a fully downloaded + verified update into place
  const m = stagedInfo(); if (!m) return null;
  for (const f of m.files) { const src = path.join(STAGE, 'files', f), dst = path.join(OVR, f); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst + '.tmp'); fs.renameSync(dst + '.tmp', dst); }
  fs.writeFileSync(CONTENT_FILE, JSON.stringify({ version: m.version })); fs.rmSync(STAGE, { recursive: true, force: true });
  return m.version;
}
try { const m = stagedInfo(); if (m && cmp(m.version, contentVersion()) > 0) commitStaged(); else if (m) fs.rmSync(STAGE, { recursive: true, force: true }); } catch {}   // staged update from last run: apply it now (this is the "on restart" part)
async function checkUpdate() {
  let feed = feedUrl(); if (!feed) throw new Error('No update feed set');
  let r; try { r = await feedFetch(feed, feed, 15000); if (!r.ok) throw new Error('Feed HTTP ' + r.status); } catch (e) {
    if (feed === LEGACY_FEED) throw e; const err = e; feed = LEGACY_FEED; try { r = await feedFetch(feed, feed, 15000); if (!r.ok) throw err; } catch { throw err; } }   // private feed down or key missing: stay on the old feed so nobody is stranded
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
      const fu = new URL(f.url, u.feed).href, r = await feedFetch(fu, u.feed, 60000); if (!r.ok) throw new Error('Download failed: ' + f.path + ' (HTTP ' + r.status + ')');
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

/* ---------- activation gate: the app opens only with a valid personal code (checked by the activation server, cached 7 days offline) ---------- */
const ACT_BASE = (process.env.PRIMEOSS_ACT || 'https://prime-oss-gate.acttw191.workers.dev').replace(/\/+$/, '');   // empty = gate off (set when the activation server is live and the owner has a code)
const GATE_OFFLINE_MS = 7 * 864e5;
const gateState = () => { if (!ACT_BASE) return { state: 'open', required: false }; const a = cfg.act; if (!a || !a.code) return { state: 'locked', required: true };
  if (a.revoked) return { state: 'revoked', required: true, name: a.name || '' }; if (Date.now() - (a.lastOk || 0) > GATE_OFFLINE_MS) return { state: 'expired', required: true, name: a.name || '' }; return { state: 'open', required: true, name: a.name || '', days: Math.max(0, Math.ceil((GATE_OFFLINE_MS - (Date.now() - a.lastOk)) / 864e5)) }; };
const gateReq = (p, code, body) => fetch(ACT_BASE + p, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + encodeURIComponent(code), 'content-type': 'application/json', 'x-device': cfg.device || '' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000) });
async function gateCheck() {
  if (!ACT_BASE || !cfg.act || !cfg.act.code) return;
  try { const r = await gateReq('/check', cfg.act.code); const j = await r.json().catch(() => ({}));
    if (r.ok) { cfg.act.lastOk = Date.now(); cfg.act.revoked = false; if (j.name) cfg.act.name = j.name; saveCfg(); }
    else if (r.status === 403 || r.status === 404) { cfg.act.revoked = true; saveCfg(); } } catch {}   // no network: keep the cached answer until it runs out
}
const FAIL_WAITS = [60e3, 600e3, 3600e3];   // after 3 free wrong tries: wait 1 min, then 10 min, then 1 hour for every further wrong try
async function gateActivate(code) {
  const lk = cfg.actFail; if (lk && lk.until > Date.now()) { const m = Math.ceil((lk.until - Date.now()) / 60e3); return { ok: false, wait: true, error: 'Too many wrong tries. Try again in ' + (m > 1 ? m + ' minutes.' : '1 minute.') }; }
  code = String(code || '').trim().toLowerCase().replace(/\s+/g, ''); if (code.length < 3) return { ok: false, error: 'Enter your activation code.' };
  if (!cfg.device) { cfg.device = crypto.randomBytes(8).toString('hex'); }
  let r, j; try { r = await gateReq('/activate', code, { device: cfg.device }); j = await r.json().catch(() => ({})); } catch { return { ok: false, error: 'Cannot reach the activation server. Check your internet and try again.' }; }
  if (r.status === 429) return { ok: false, error: j.error || 'Too many wrong tries. Wait a while.' };
  if (r.status === 404) { const f = cfg.actFail = cfg.actFail || { n: 0, until: 0 }; f.n++; if (f.n > 3) f.until = Date.now() + FAIL_WAITS[Math.min(FAIL_WAITS.length - 1, f.n - 4)]; saveCfg(); return { ok: false, error: 'That code is not valid.' }; } if (!r.ok) return { ok: false, error: j.error || 'This code cannot be used.' };
  cfg.actFail = null; cfg.act = { code, name: j.name || '', lastOk: Date.now(), revoked: false }; cfg.updateUrl = ACT_BASE + '/feed/update.json'; saveCfg(); return { ok: true, name: cfg.act.name };
}
if (ACT_BASE) { setTimeout(gateCheck, 3000); setInterval(gateCheck, 2 * 3600e3); }
async function handler(req, res) {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname.startsWith('/api/')) {
    if (!authorized(req, u)) return send(res, 403, { error: 'locked', pinRequired: !isLocal(req) && cfg.remote });
    if (u.searchParams.get('pin') && !isLocal(req)) res.setHeader('set-cookie', 'pin=' + cfg.pin + '; Path=/; HttpOnly');
    if (u.pathname === '/api/gate/state') { if (gateState().state === 'expired') await gateCheck(); return send(res, 200, gateState()); }
    if (u.pathname === '/api/gate/activate' && req.method === 'POST') { let b = {}; try { b = JSON.parse(await readBody(req)); } catch {} const o = await gateActivate(b.code); return send(res, o.ok ? 200 : 400, o); }
    if (ACT_BASE && gateState().state !== 'open' && u.pathname !== '/api/status') return send(res, 403, { error: 'activation required', gate: true });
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
      if (u.pathname.startsWith('/api/dl/')) return dlApi(req, res, u);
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
      if (u.pathname === '/api/torrent/info' || u.pathname === '/api/torrent/stream' || u.pathname === '/api/torrent/status' || u.pathname === '/api/torrent/stop') return torrentProxy(req, res, u);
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
try { fs.rmSync(path.join(DATA, 'torrent-tmp'), { recursive: true, force: true }); } catch {}   // leftovers from a run that was killed (Windows cannot run cleanup code when the app is ended)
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
  if (u.pathname.endsWith('/stop') && !tPort) return send(res, 200, { ok: true });
  let port; try { port = await torrentEngine(); } catch (e) { return send(res, 502, { error: String(e.message || e) }); }
  const kind = u.pathname.endsWith('/stop') ? 'stop' : u.pathname.endsWith('/info') ? 'info' : u.pathname.endsWith('/status') ? 'status' : 'stream', headers = {}; if (req.headers.range) headers.range = req.headers.range;
  const pr = http.request({ host: '127.0.0.1', port, path: '/' + kind + u.search, method: req.method, headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  pr.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'torrent engine not reachable' }); else try { res.end(); } catch {} });
  res.on('close', () => pr.destroy()); pr.end();
}
/* ---------- explicit downloads: kept on disk in a folder the user can see (streaming itself only uses a small temporary cache) ---------- */
const DLFILE = path.join(DATA, 'downloads.json'); let DL = []; try { DL = JSON.parse(fs.readFileSync(DLFILE, 'utf8')); } catch {}
DL.forEach(d => { if (d.state === 'downloading' || d.state === 'starting') d.state = 'paused'; d.speed = 0; });
const saveDL = () => { try { fs.writeFileSync(DLFILE, JSON.stringify(DL.map(d => { const { ac, proc, ...x } = d; return x; }))); } catch {} };
const drives = () => { if (process.platform !== 'win32') return []; const out = [], sys = String(process.env.SystemDrive || 'C:').toUpperCase(); for (let c = 67; c <= 90; c++) { const L = String.fromCharCode(c) + ':', root = L + '\\'; try { if (!fs.existsSync(root)) continue; const s = fs.statfsSync(root); out.push({ root, path: root + 'Prime OSS', free: s.bavail * s.bsize, size: s.blocks * s.bsize, system: L === sys }); } catch {} } return out; };
let dlAuto = null;
const dlDir = () => { if (cfg.dlDir) return cfg.dlDir; if (dlAuto) return dlAuto; const ds = drives(), other = ds.filter(d => !d.system && d.free > 20e9).sort((a, b) => b.free - a.free)[0];   // default: the roomiest drive that is not the system drive (the system SSD stays free for Windows); else Downloads
  return dlAuto = other ? other.path : (process.env.PRIMEOSS_DL || path.join(os.homedir(), 'Downloads', 'Prime OSS')); };
const safeName = s => String(s || 'video').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 120) || 'video';
const uniqFile = (dir, base, ext) => { let n = 1, f = base + ext; while (fs.existsSync(path.join(dir, f)) || DL.some(d => d.file === path.join(dir, f))) f = `${base} (${++n})${ext}`; return path.join(dir, f); };
function engGet(p) { return torrentEngine().then(port => new Promise((ok, no) => { http.get({ host: '127.0.0.1', port, path: p }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { ok(JSON.parse(b)); } catch { no(new Error('bad answer')); } }); }).on('error', no); })); }
const dlTorrentQ = d => { const q = new URLSearchParams(d.q); q.set('dir', d.dir); return q.toString(); };
function hlsDownload(d, first) {   // playlists (.m3u8) cannot be saved as a file: ffmpeg fetches all parts and joins them into one video file, no re-encoding
  if (!FF) { d.state = 'error'; d.err = 'ffmpeg is not available in this build'; return; }
  const out = d.file, part = out + '.part'; try { fs.rmSync(part, { force: true }); } catch {}
  d.state = 'downloading'; d.err = ''; d.unit = 'pct'; d.got = 0; d.size = 1000; d.bytes = 0;
  ffprobe(d.url, d.headers, d.ua).then(pr => { d.dur = pr.duration || 0; });
  const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-nostats', ...ffHeaders(d.headers, d.ua === 'vlc' ? UA_VLC : UA_CHROME), '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4', '-i', d.url, '-map', '0:v:0?', '-map', '0:a?', '-c', 'copy', '-f', 'matroska', '-progress', 'pipe:1', part], { windowsHide: true });
  lowPrio(p); d.proc = p; let err = '', buf = '', t0 = Date.now(), b0 = 0;
  p.stderr.on('data', c => { err += c; if (err.length > 3000) err = err.slice(-3000); });
  p.stdout.on('data', c => { buf += c; let m; while ((m = /out_time_us=(\d+)/g.exec(buf)) && false); const all = [...buf.matchAll(/out_time_(?:us|ms)=(\d+)/g)]; if (all.length) { const sec = +all[all.length - 1][1] / 1e6; if (d.dur > 0) d.got = Math.min(999, Math.round(sec / d.dur * 1000)); } buf = buf.slice(-400);
    try { d.bytes = fs.statSync(part).size; const dt = Date.now() - t0; if (dt > 1500) { d.speed = Math.round((d.bytes - b0) / dt * 1000); t0 = Date.now(); b0 = d.bytes; } } catch {} });
  p.on('error', e => { d.proc = null; d.state = 'error'; d.err = String(e.message || e); saveDL(); });
  p.on('close', code => { d.proc = null; d.speed = 0;
    if (d.state === 'paused' || d.state === 'cancelled') { saveDL(); return; }
    let sz = 0; try { sz = fs.statSync(part).size; } catch {}
    if (code === 0 && sz > 1048576) { try { fs.renameSync(part, out); d.state = 'done'; d.got = d.size = 1000; d.bytes = sz; } catch (e) { d.state = 'error'; d.err = String(e.message || e); } }
    else { d.state = 'error'; d.err = code === 0 ? 'The stream gave only ' + Math.round(sz / 1024) + ' KB, not a full video' : (err.trim().split('\n').slice(-1)[0] || 'ffmpeg stopped').slice(0, 160); try { fs.rmSync(part, { force: true }); } catch {} }
    saveDL(); });
}
async function parDownload(d, total, ac, hdr, url, bad) {
  const part = d.file + '.part', CH = 2 * 1048576, N = Math.ceil(total / CH), W = 8; hdr = { ...hdr }; delete hdr.range;
  if (!Array.isArray(d.pdone)) d.pdone = []; const done = new Set(d.pdone); let fd;
  try { fd = fs.openSync(part, fs.existsSync(part) && d.pdone.length ? 'r+' : 'w+'); fs.ftruncateSync(fd, total); } catch (e) { throw bad('Cannot write in the download folder: ' + (e.code || e.message)); }
  const sz = i => Math.min(CH, total - i * CH), part_ = new Map(); let doneBytes = 0; for (const i of done) doneBytes += sz(i);
  d.size = total; d.unit = ''; d.got = doneBytes; const q = []; for (let i = 0; i < N; i++) if (!done.has(i)) q.push(i);
  let fail = null, t0 = Date.now(), b0 = d.got; const upd = () => { let p = 0; for (const v of part_.values()) p += v; d.got = doneBytes + p; };
  const tm = setInterval(() => { const dt = Date.now() - t0; d.speed = Math.round((d.got - b0) / dt * 1000); t0 = Date.now(); b0 = d.got; }, 1500);
  const work = async () => { while (!fail && q.length && !ac.signal.aborted) { const i = q.shift(); let ok = false;
      for (let a = 0; a < 6 && !ok && !ac.signal.aborted; a++) { try { part_.set(i, 0); upd(); const st = i * CH, en = st + sz(i) - 1;
          const r = await fetch(url, { headers: { ...hdr, range: 'bytes=' + st + '-' + en }, redirect: 'follow', signal: ac.signal }); if (r.status !== 206) throw new Error('HTTP ' + r.status);
          const rd = r.body.getReader(); let pos = st; for (;;) { const x = await rd.read(); if (x.done) break; fs.writeSync(fd, x.value, 0, x.value.length, pos); pos += x.value.length; part_.set(i, pos - st); upd(); }
          if (pos !== en + 1) throw new Error('short piece'); ok = true; } catch (e) { if (ac.signal.aborted) return; await new Promise(k => setTimeout(k, 800 * (a + 1))); } }
      part_.delete(i); if (!ok) { fail = new Error('The host keeps dropping the connection'); return; } done.add(i); doneBytes += sz(i); d.pdone.push(i); upd(); if (d.pdone.length % 8 === 0) saveDL(); } };
  try { await Promise.all(Array.from({ length: Math.min(W, q.length || 1) }, work)); } finally { clearInterval(tm); try { fs.closeSync(fd); } catch {} }
  if (ac.signal.aborted) { d.state = 'paused'; d.speed = 0; d.ac = null; saveDL(); return; }
  if (fail) throw fail; if (done.size < N) throw new Error('download incomplete');
  const hd = Buffer.alloc(16); const f2 = fs.openSync(part, 'r'); fs.readSync(f2, hd, 0, 16, 0); fs.closeSync(f2); if (/^\s*(<|\{|#EXTM3U)/.test(hd.toString('latin1'))) { try { fs.rmSync(part, { force: true }); } catch {} d.pdone = []; throw bad('The host sent a web page or text, not a video. This source cannot be downloaded directly.'); }
  fs.renameSync(part, d.file); d.state = 'done'; d.speed = 0; d.got = d.size = total; d.pdone = []; d.ac = null; saveDL();
}
function httpDownload(d) {
  if (d.ac || d.proc) return; if (d.hls) return hlsDownload(d);
  const ac = d.ac = new AbortController(), part = d.file + '.part'; let have = 0; if (!Array.isArray(d.pdone)) { try { have = fs.statSync(part).size; } catch {} }
  d.state = 'downloading'; d.err = ''; const hdr = reqH(d.headers, d.ua === 'vlc' ? UA_VLC : UA_CHROME); if (have > 0) hdr.range = 'bytes=' + have + '-';
  const bad = m => { const e = new Error(m); e.final = true; return e; };
  (async () => {
    if (have === 0) {   // many hosts slow down each single connection: when ranges work, the file is fetched in 4 MB pieces over 8 connections at once
      try { const pr = await fetch(d.url, { headers: { ...hdr, range: 'bytes=0-0' }, redirect: 'follow', signal: ac.signal }), cr = /\/(\d+)$/.exec(pr.headers.get('content-range') || ''), pct = (pr.headers.get('content-type') || '').toLowerCase(); try { pr.body.cancel(); } catch {}
        if (pr.status === 206 && cr && +cr[1] > 8388608 && !/^text\/|mpegurl|json|html|xml/.test(pct)) return await parDownload(d, +cr[1], ac, hdr, pr.url || d.url, bad); } catch (e) { if (e.final || ac.signal.aborted) throw e; }
    }
    const r = await fetch(d.url, { headers: hdr, redirect: 'follow', signal: ac.signal }); if (!r.ok && r.status !== 206) throw bad('The host answered HTTP ' + r.status);
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (/mpegurl/.test(ct) || /\.m3u8(\?|$)/i.test(r.url)) { try { r.body.cancel(); } catch {} d.ac = null; d.hls = true; d.file = d.file.replace(/\.[a-z0-9]+$/i, '.mkv'); return hlsDownload(d); }
    const resumed = r.status === 206 && have > 0; if (!resumed) have = 0;
    const reader = r.body.getReader(); let first = await reader.read(); const head = first.value ? Buffer.from(first.value.subarray(0, 16)).toString('latin1') : '';
    if (/^#EXTM3U/.test(head)) { try { reader.cancel(); } catch {} d.ac = null; d.hls = true; d.file = d.file.replace(/\.[a-z0-9]+$/i, '.mkv'); return hlsDownload(d); }
    const total = +((r.headers.get('content-range') || '').split('/')[1]) || (+r.headers.get('content-length') || 0) + have;
    if (/^(text\/|application\/(json|xml|xhtml|javascript))/.test(ct) || /^\s*(<|\{|\[)/.test(head)) throw bad('The host sent a web page or text, not a video (' + (ct.split(';')[0] || 'unknown type') + '). This source cannot be downloaded directly.');
    d.size = total; d.got = have; const ws = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' }); let t0 = Date.now(), b0 = d.got;
    try { for (;;) { if (first.done) break; const value = first.value; if (!ws.write(value)) await new Promise(k => ws.once('drain', k)); d.got += value.length; const dt = Date.now() - t0; if (dt > 1000) { d.speed = Math.round((d.got - b0) / dt * 1000); t0 = Date.now(); b0 = d.got; } first = await reader.read(); } } finally { await new Promise(k => ws.end(k)); }
    if (d.got < 1048576 && !(d.size && d.got >= d.size && /^video\//.test(ct) && d.got > 100000)) { try { fs.rmSync(part, { force: true }); } catch {} throw bad('The host returned only ' + Math.round(d.got / 1024) + ' KB, not a full video. This source cannot be downloaded directly.'); }
    fs.renameSync(part, d.file); d.state = 'done'; d.speed = 0; d.size = d.got; d.ac = null; saveDL();
  })().catch(e => { d.ac = null; d.speed = 0; if (d.state === 'downloading') { d.state = ac.signal.aborted ? 'paused' : 'error'; d.err = ac.signal.aborted ? '' : String(e.message || e); } saveDL(); });
}
async function dlRefresh() {
  if (!tPort) return;   // engine not running: nothing live
  for (const d of DL.filter(x => x.kind === 'torrent' && (x.state === 'downloading' || x.state === 'starting'))) {
    try { const j = await engGet('/dl/info?ih=' + d.ih); if (j.state === 'none') { d.state = 'paused'; continue; } d.state = j.state; d.err = j.error || ''; if (j.name && !d.name) d.name = j.name; d.size = j.size || d.size; d.got = j.got || 0; d.speed = j.speed || 0; d.peers = j.peers || 0; if (j.path) d.file = j.path; if (j.state === 'done') { d.speed = 0; saveDL(); } } catch {}
  }
}
const dlPublic = d => ({ id: d.id, kind: d.kind, unit: d.unit || '', bytes: d.bytes || 0, title: d.title, state: d.state, size: d.size || 0, got: d.got || 0, speed: d.speed || 0, peers: d.peers || 0, err: d.err || '', file: d.file || '', t: d.t });
async function dlApi(req, res, u) {
  if (!isLocal(req)) return send(res, 403, { error: 'downloads can only be managed on this PC' });
  const k = u.pathname.slice(8), id = u.searchParams.get('id'), d = DL.find(x => x.id === id);
  if (k === 'list') { await dlRefresh(); return send(res, 200, { dir: dlDir(), items: DL.map(dlPublic) }); }
  if (k === 'drives') return send(res, 200, { dir: dlDir(), drives: drives() });
  if (k === 'dir') { const set = u.searchParams.get('set'); if (set != null) { if (!path.isAbsolute(set)) return send(res, 400, { error: 'Enter a full folder path, like C:\\Users\\you\\Videos' }); try { fs.mkdirSync(set, { recursive: true }); fs.accessSync(set, fs.constants.W_OK); } catch (e) { return send(res, 400, { error: 'Cannot use that folder: ' + (e.code || e.message) }); } cfg.dlDir = set; saveCfg(); dlAuto = null; } return send(res, 200, { dir: dlDir() }); }
  if (k === 'start') {
    const url = u.searchParams.get('url') || '', title = safeName(u.searchParams.get('title')), dir = dlDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return send(res, 400, { error: 'Cannot create the download folder: ' + (e.code || e.message) }); }
    let tu; try { tu = new URL(url, 'http://127.0.0.1'); } catch { return send(res, 400, { error: 'bad link' }); }
    if (tu.pathname === '/api/torrent/stream') {
      const ih = (tu.searchParams.get('ih') || '').toLowerCase(); if (!/^[a-f0-9]{40}$/.test(ih) && !/^[a-z2-7]{32}$/.test(ih)) return send(res, 400, { error: 'bad torrent' });
      const ex = DL.find(x => x.kind === 'torrent' && x.ih === ih && x.state !== 'error' && x.state !== 'done'); if (ex) return send(res, 200, dlPublic(ex));
      const q = {}; for (const p of ['ih', 'idx', 'tr', 'px']) if (tu.searchParams.has(p)) q[p] = tu.searchParams.get(p);
      const e = { id: crypto.randomBytes(6).toString('hex'), kind: 'torrent', title, ih, q, dir, state: 'starting', size: 0, got: 0, file: '', t: Date.now() }; DL.push(e); saveDL();
      try { const j = await engGet('/dl/start?' + dlTorrentQ(e)); if (!j.state) { e.state = 'error'; e.err = 'Torrent downloads need the newest full app download (this install still has the old torrent engine)'; } else e.state = j.state === 'none' ? 'starting' : j.state; } catch (er) { e.state = 'error'; e.err = String(er.message || er); } saveDL(); return send(res, 200, dlPublic(e));
    }
    if (!okUrl(url) || /^magnet:/i.test(url)) return send(res, 400, { error: 'This source has no direct link to download' });
    const ext = (/\.(mp4|mkv|m4v|avi|mov|webm|ts|m2ts)(?:$|\?)/i.exec(new URL(url).pathname + '?') || [])[1]; const e = { id: crypto.randomBytes(6).toString('hex'), kind: 'http', title, url, headers: decH(u.searchParams.get('h')), ua: u.searchParams.get('ua') || '', dir, file: uniqFile(dir, title, '.' + (ext || 'mp4').toLowerCase()), state: 'starting', size: 0, got: 0, t: Date.now() };
    DL.push(e); saveDL(); httpDownload(e); return send(res, 200, dlPublic(e));
  }
  if (!d && k !== 'open') return send(res, 404, { error: 'unknown download' });
  if (k === 'pause') { if (d.kind === 'http') { d.state = 'paused'; if (d.ac) d.ac.abort(); if (d.proc) try { d.proc.kill('SIGKILL'); } catch {} } else { d.state = 'paused'; try { await engGet('/dl/pause?ih=' + d.ih); } catch {} } d.speed = 0; saveDL(); return send(res, 200, dlPublic(d)); }
  if (k === 'resume') {
    if (d.kind === 'http') { d.ac = null; d.proc = null; httpDownload(d); } else { try { let j = await engGet('/dl/resume?ih=' + d.ih); if (j.state === 'none') j = await engGet('/dl/start?' + dlTorrentQ(d)); d.state = j.state; } catch (er) { d.state = 'error'; d.err = String(er.message || er); } }
    saveDL(); return send(res, 200, dlPublic(d));
  }
  if (k === 'cancel' || k === 'remove') {
    const keep = k === 'remove' && d.state === 'done';   // "remove" on a finished item only clears the list entry, the file stays
    if (d.kind === 'http') { d.state = keep ? d.state : 'cancelled'; try { d.ac && d.ac.abort(); } catch {} try { d.proc && d.proc.kill('SIGKILL'); } catch {} if (!keep) { for (let i = 0; i < 25; i++) { try { fs.rmSync(d.file + '.part', { force: true }); if (!fs.existsSync(d.file + '.part')) break; } catch {} await new Promise(k => setTimeout(k, 200)); } if (d.state !== 'done') { try { fs.rmSync(d.file, { force: true }); } catch {} } d.pdone = []; } }   // Windows keeps the file locked for a moment after the stop, so the delete retries
    else if (!keep && tPort) { try { await engGet('/dl/cancel?del=1&ih=' + d.ih); } catch {} }
    DL = DL.filter(x => x !== d); saveDL(); return send(res, 200, { ok: true });
  }
  if (k === 'open') {
    const dir = dlDir(); let target = d && d.file && fs.existsSync(d.file) ? d.file : dir; try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const rel = path.relative(dir, target); if (rel.startsWith('..') || path.isAbsolute(rel)) target = dir;   // only ever opens inside the download folder
    try { if (process.platform === 'win32') { const opts = { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }; spawn('explorer.exe', [target === dir ? '"' + dir + '"' : '/select,"' + target + '"'], opts).on('error', () => {}).unref(); }   // Explorer needs the path in quotes exactly like this, otherwise it opens Documents
    else { const c = process.platform === 'darwin' ? ['open', target === dir ? [dir] : ['-R', target]] : ['xdg-open', [target === dir ? dir : path.dirname(target)]]; spawn(c[0], c[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } } catch {}
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'unknown' });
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
