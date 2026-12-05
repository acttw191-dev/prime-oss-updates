/* Nova - providers architecture
   A provider is either a Stremio-style addon (manifest URL) or an M3U list.
   Every provider can be switched on/off. To add a new provider kind later, add a loader
   in LOADERS and a stream resolver in STREAMERS. */
const $ = s => document.querySelector(s);
const LS = { get:(k,d)=>{try{return JSON.parse(localStorage.getItem(k))??d}catch{return d}}, set:(k,v)=>{try{localStorage.setItem(k,JSON.stringify(v))}catch{}} };
const px = u => '/api/proxy?url=' + encodeURIComponent(u);
const jget = async u => { try { const r = await fetch(px(u)); if(!r.ok) throw new Error(r.status); return await r.json(); }
  catch (e) { const r = await fetch(u); if(!r.ok) throw new Error(r.status); return r.json(); } }; // fallback: straight from the app when the local proxy gives a cut-off answer (older shells cut compressed replies)
const esc = s => String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const toast = m => { const t=$('#toast'); t.textContent=m; t.classList.add('show'); clearTimeout(toast.h); toast.h=setTimeout(()=>t.classList.remove('show'),2800); };

let providers = [], cfg = {}, lastRev = 0, prog = {};
const lget = async u => { const r = await fetch(u); if (!r.ok) throw new Error(r.status); return r.json(); };
let catalogs = [];      // {provider, title, type, items[]}
let APPV = '?'; fetch('/api/status').then(r => r.json()).then(s => { APPV = s.shell || '?'; }).catch(() => {});
let m3uMeta = {};
let m3uData = {};       // providerId -> parsed items (memory)
let route = 'home';
const save = () => fetch('/api/config', { method:'PUT', body: JSON.stringify({ providers: providers.map(({ manifest, ...p }) => p) }) }).then(r => r.json()).then(c => { cfg = c; lastRev = c.rev; });
async function pullProg() { try { prog = await lget('/api/progress'); } catch {} }
async function pullConfig() { cfg = await lget('/api/config'); lastRev = cfg.rev; providers = cfg.providers.map(p => ({ ...(providers.find(o => o.id===p.id && o.url===p.url)||{}), ...p })); m3uData = {}; }
setInterval(async () => { try { const { rev } = await lget('/api/rev'); if (rev !== lastRev && $('#player').classList.contains('hidden')) { await pullConfig(); await loadAll(); toast('Synced from website'); } } catch {} }, 3000);

/* ---------- M3U ---------- */
function parseM3U(text, pid) {
  const out = []; let cur = null, opt = {};
  const hdrs = (u, o) => { const h = { ...o }; const i = u.indexOf('|'); if (i > 0 && /^https?:/i.test(u)) { new URLSearchParams(u.slice(i + 1)).forEach((v, k) => { h[k.toLowerCase().replace('referrer','referer')] = v; }); u = u.slice(0, i); } return [u, Object.keys(h).length ? h : undefined]; };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF')) {
      const at = {}; line.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => { at[k.toLowerCase()] = v; return ''; });
      const lq = line.lastIndexOf('"'), ci = line.indexOf(',', lq >= 0 ? lq : 0), nm = ci >= 0 ? line.slice(ci + 1).trim() : '';
      cur = { name: nm || at['tvg-name'] || at['tvg-id'] || 'Untitled', logo: at['tvg-logo'] || at['logo'] || '', group: at['group-title'] || '', tvgId: at['tvg-id'] || '', chno: at['tvg-chno'] || '' };
    } else if (/^#EXTGRP:/i.test(line)) { if (cur && !cur.group) cur.group = line.slice(8).trim();
    } else if (/^#EXTVLCOPT:/i.test(line)) {
      const m = line.match(/^#EXTVLCOPT:\s*http-(user-agent|referrer|referer|origin)\s*=\s*(.*)$/i); if (m) opt[m[1].toLowerCase().replace('referrer', 'referer')] = m[2].trim();
    } else if (cur && line && !line.startsWith('#')) { const [u, h] = hdrs(line, opt); cur.url = u; cur.headers = h; out.push(cur); cur = null; opt = {}; }
  }
  const items = new Map();
  for (const e of out) {
    const g = e.group.toLowerCase(), pe = parseEp(e.name), ep = pe ? [null, pe.show, pe.s, pe.e] : null;
    let type = /\/series\//i.test(e.url) ? 'series' : /\/movie\//i.test(e.url) ? 'movie' : /\/live\//i.test(e.url) ? 'tv'
      : ep || /series|\bshows?\b|séries|مسلسل|انمي/.test(g) ? 'series' : /movie|film|vod|cinema|peliculas|filmes|افلام|أفلام|فيلم/.test(g) || /\.(mp4|mkv|avi|mov|webm)(\?|$)/i.test(e.url) ? 'movie' : 'tv';
    if (type === 'series') {
      const show = (ep ? ep[1] : e.group.replace(/^series:?\s*/i,'')) || e.name, id = 'm3u:' + pid + ':' + show;
      if (!items.has(id)) items.set(id, { id, type:'series', name:show, poster:e.logo, src:'m3u', pid, group:e.group, videos:[] });
      const s = ep ? +ep[2] : 1, n = ep ? +ep[3] : items.get(id).videos.length + 1;
      items.get(id).videos.push({ season:s, episode:n, title:e.name, url:e.url, headers:e.headers });
    } else {
      const id = 'm3u:' + pid + ':' + e.url;
      items.set(id, { id, type, name:e.name, poster:e.logo, tvgId:e.tvgId, src:'m3u', pid, url:e.url, group:e.group, headers:e.headers, chno:+e.chno || 0 });
    }
  }
  return [...items.values()];
}

/* ---------- loaders ---------- */
const base = p => p.url.replace(/\/manifest\.json.*$/, '').replace(/\/$/, '');
const IMG = 'https://image.tmdb.org/t/p/';
const tm = (p, q = {}) => lget('/api/tmdb?p=' + encodeURIComponent(p) + '&q=' + encodeURIComponent(new URLSearchParams(q).toString()));
const mapT = (x, type) => ({ id:`tmdb:${type}:${x.id}`, type, name:x.title||x.name, poster:x.poster_path?IMG+'w342'+x.poster_path:'', background:x.backdrop_path?IMG+'w1280'+x.backdrop_path:'',
  description:x.overview, releaseInfo:(x.release_date||x.first_air_date||'').slice(0,4), imdbRating:x.vote_average?x.vote_average.toFixed(1):'', src:'tmdb', pid:'tmdb' });
const TMDB_CATS = [['/trending/movie/week','Trending movies','movie'],['/movie/popular','Popular movies','movie'],['/movie/top_rated','Top rated movies','movie'],['/movie/now_playing','Now in cinemas','movie'],
  ['/trending/tv/week','Trending series','series'],['/tv/popular','Popular series','series'],['/tv/top_rated','Top rated series','series']];
const LOADERS = {
  async tmdb(p) {
    const r = await Promise.all(TMDB_CATS.map(([path, title, type]) => tm(path).then(j => ({ provider:p, title, sub:'TMDB · ' + type, type, items:(j.results||[]).map(x => mapT(x, type)) })).catch(() => null)));
    const ok = r.filter(Boolean); if (!ok.length) throw new Error('check your TMDB key'); return ok;
  },
  async addon(p) {
    if (!p.manifest) { p.manifest = await jget(p.url); manifestSave(p, p.manifest); } else jget(p.url).then(m => { p.manifest = m; manifestSave(p, m); }).catch(() => {});   // use the cached manifest now, refresh it in the background
    p.name = p.manifest.name || p.name;
    const res = [];
    for (const c of (p.manifest.catalogs || []).slice(0, p.maxCats || 99)) {
      const req = (c.extra || []).some(x => x.isRequired) || (c.extraRequired || []).length;
      if (req) continue;
      res.push(jget(`${base(p)}/catalog/${c.type}/${c.id}.json`).then(j => ({ provider:p, title:`${c.name || c.id}`, sub:`${p.name} · ${c.type}`, type:c.type,
        items:(j.metas||[]).map(m => ({ ...m, src:'addon', pid:p.id, poster:m.poster, name:m.name })) })).catch(()=>null));
    }
    return (await Promise.all(res)).filter(Boolean).filter(c => c.items.length);
  },
  async m3u(p) {
    if (!m3uData[p.id]) {
      const xt = xtFromUrl(p.url); let xtErr = null;
      if (xt && !p.text) { try { await loadXtream(p, xt); m3uMeta[p.id] = { tvg: '' }; } catch (e) { if (e.fatal) throw e; xtErr = e; delete m3uData[p.id]; } }
      if (!m3uData[p.id]) {
        let text = p.text, st = 200;
        if (!text) { try { const r = await fetchText(p.url, 90000, xt); text = r.text; st = r.status; } catch (e) { throw new Error((xtErr ? 'Xtream API: ' + xtErr.message + ' · ' : '') + e.message); } }
        if (!text.includes('#EXTINF')) throw new Error((isPortalUrl(p.url) ? 'this is a portal address, not a playlist: remove it and add it with the Xtream Codes login (server, username, password). ' : '') + ((xtErr ? 'Xtream API: ' + xtErr.message + ' · ' : '') + `the playlist link answered HTTP ${st} and it is not an M3U list: "${maskCreds(text, xt) || 'empty response'}"`));
        const tv = (text.match(/^#EXTM3U[^\n]*?(?:url-tvg|x-tvg-url)="([^"]+)"/i) || [])[1];
        m3uMeta[p.id] = { tvg: tv ? tv.split(',')[0].trim() : '' };
        m3uData[p.id] = parseM3U(text, p.id); await addXtreamSeries(p);
      }
    }
    const items = m3uData[p.id], out = [];
    const groups = { movie:'Movies', series:'Series', tv:'Live TV' };
    for (const t of ['movie','series','tv']) { const it = items.filter(i => i.type === t); if (!it.length) continue;
      if (it.length > 60) { const by = new Map(); it.forEach(i => { const k = i.group || 'Other'; if (!by.has(k)) by.set(k, []); by.get(k).push(i); });
        [...by.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 60).forEach(([k, l]) => out.push({ provider:p, title:k, sub:`${p.name} · ${groups[t]} · ${l.length}`, type:t, items:t === 'tv' ? l.sort((a, b) => (a.chno || 1e9) - (b.chno || 1e9)) : l })); }
      else out.push({ provider:p, title:`${p.name} · ${groups[t]}`, sub:'M3U', type:t, items:it }); }
    return out;
  }
};

/* catalogs are cached per provider (stale-while-revalidate): the home screen shows at once, fresh data replaces it as each provider answers */
const CKEY = 'pcache:v1:', MKEY = 'pmanifest:v1:';
const slimItem = m => ({ id:m.id, type:m.type, name:m.name, poster:m.poster, background:m.background, logo:m.logo, releaseInfo:m.releaseInfo, imdbRating:m.imdbRating, year:m.year, genres:(m.genres||[]).slice(0,4), runtime:m.runtime, description:String(m.description||'').slice(0,300), src:m.src, pid:m.pid, group:m.group, url:m.url, headers:m.headers, chno:m.chno });
const cacheSave = (p, cats) => { if (p.kind === 'm3u') return; try { localStorage.setItem(CKEY + p.id, JSON.stringify({ t:Date.now(), url:p.url, cats:cats.map(c => ({ title:c.title, sub:c.sub, type:c.type, items:c.items.slice(0, 40).map(slimItem) })) })); } catch {} };
const cacheLoad = p => { if (p.kind === 'm3u') return null; try { const j = JSON.parse(localStorage.getItem(CKEY + p.id)); return j && j.url === p.url ? j.cats.map(c => ({ ...c, provider:p })) : null; } catch { return null; } };
const manifestSave = (p, m) => { try { localStorage.setItem(MKEY + p.id, JSON.stringify({ url:p.url, m })); } catch {} };
const manifestLoad = p => { try { const j = JSON.parse(localStorage.getItem(MKEY + p.id)); return j && j.url === p.url ? j.m : null; } catch { return null; } };
const sortCats = () => catalogs.sort((a, b) => providers.indexOf(a.provider) - providers.indexOf(b.provider));
let srT = 0;
const softRender = () => { if (srT) return; srT = setTimeout(() => { srT = 0; if (!['home', 'movie', 'series', 'tv'].includes(route) || !$('#detail').classList.contains('hidden') || !$('#picker').classList.contains('hidden')) return; const v = $('#view'), st = v.scrollTop; render(); v.scrollTop = st; }, 250); };
function hydrate(p) { if (p.kind === 'addon' && !p.manifest) { const m = manifestLoad(p); if (m) { p.manifest = m; p.name = m.name || p.name; } } }
const refreshProvider = p => LOADERS[p.kind](p).then(cats => { if (!p.on) return; catalogs = catalogs.filter(c => c.provider !== p).concat(cats); cacheSave(p, cats); sortCats(); chips(); softRender(); })
  .catch(e => toast(`${p.name || 'Provider'}: could not load (${e.message}) [Prime OSS v${APPV}]`));
async function loadAll() {
  const on = providers.filter(p => p.on); on.forEach(hydrate);
  catalogs = []; let any = false;
  on.forEach(p => { const c = cacheLoad(p); if (c && c.length) { catalogs.push(...c); any = true; } });
  sortCats(); chips();
  if (any) { render(); } else $('#view').innerHTML = '<div class="spin"></div>';
  await Promise.all(on.map(refreshProvider));
  chips(); if (!any) render(); else softRender();
}
function chips() {
  $('#chips').innerHTML = providers.filter(p=>p.on).map(p => `<span class="chip ${p.kind}">${esc(p.name)}</span>`).join('');
}

/* ---------- views ---------- */
const ICON = {
  home:'<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/><path d="M10 19.5v-5h4v5"/>',
  movie:'<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4"/>',
  series:'<rect x="3" y="6" width="18" height="12" rx="2.5"/><path d="m10 9.5 5 2.5-5 2.5z"/><path d="M8 21h8"/>',
  tv:'<rect x="3" y="7" width="18" height="12" rx="2.5"/><path d="m8 3 4 4 4-4"/><circle cx="12" cy="13" r="1.6"/>',
  updates:'<path d="M12 2.5c3 2 4.5 5 4.5 8.5l-2 2.5h-5L7.5 11c0-3.5 1.5-6.5 4.5-8.5z"/><circle cx="12" cy="9" r="1.5"/><path d="M9.5 13.5 7 16l2 .5M14.5 13.5 17 16l-2 .5"/><path d="M10.5 17c0 2 .7 3.5 1.5 4.5.8-1 1.5-2.5 1.5-4.5"/>',
  about:'<path d="m12 2.5 2.3 2.1 3.1-.4.9 3 2.7 1.6-1 2.9 1 2.9-2.7 1.6-.9 3-3.1-.4-2.3 2.1-2.3-2.1-3.1.4-.9-3L3 15.2l1-2.9-1-2.9 2.7-1.6.9-3 3.1.4z"/><path d="m12 8.2 1.1 2.3 2.5.3-1.8 1.7.5 2.5-2.3-1.2-2.3 1.2.5-2.5-1.8-1.7 2.5-.3z"/>',
  appearance:'<path d="M12 3C7 3 3 6.800 3 11.500c0 3 2.200 4.500 4 4.500h1.500c1 0 1.500.8 1.500 1.500 0 .8-.5 1.500-.5 2.300 0 .9.8 1.200 2.500 1.200 5 0 9-3.800 9-8.500S17 3 12 3z"/><circle cx="7.500" cy="10.500" r="1.100" fill="currentColor"/><circle cx="11" cy="7" r="1.100" fill="currentColor"/><circle cx="15.500" cy="8" r="1.100" fill="currentColor"/>',
  contact:'<path d="M4 5.5h16V16H10l-4.500 3.500V16H4z"/><path d="M9.500 9l-2 2 2 2M14.500 9l2 2-2 2"/>',
  providers:'<circle cx="12" cy="12" r="2.4" fill="currentColor"/><circle cx="5" cy="7" r="1.8"/><circle cx="19.500" cy="8" r="1.8"/><circle cx="12" cy="20" r="1.8"/><path d="M6.500 8l3.600 2.600M18 9l-4 2.400M12 18.200v-3.800"/>'
};
const svg = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[k]||''}</svg>`;
Object.assign(ICON, {
  search:'<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  lib:'<path d="M4 9.5h16V20H4z"/><path d="M6.5 6.5h11M9 3.5h6"/>',
  settings:'<circle cx="12" cy="12" r="3"/><path d="M12 3v2.6M12 18.4V21M3 12h2.6M18.4 12H21M5.6 5.6l1.9 1.9M16.5 16.5l1.9 1.9M5.6 18.4l1.9-1.9M16.5 7.5l1.9-1.9"/>',
  back:'<path d="M19 12H5M11 5l-7 7 7 7"/>', dots:'<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
  play:'<path d="M8 5.5v13l11-6.5z" fill="currentColor"/>'
});
const NAV = [['home','Home'],['search','Search'],['lib','Library'],['movie','Movies'],['series','Series'],['tv','Live TV'],['pl','My Playlist'],['downloads','Downloads'],['settings','Settings']];
ICON.downloads = '<path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19h14"/>';
ICON.pl = '<rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 21h8M12 17v4"/><path d="M7.5 8.5h6M7.5 12h9"/>';
const SUB = ['providers','appearance','updates','about','contact'];
function nav() {
  document.body.dataset.route = route;
  $('#rail .rl').innerHTML = NAV.map(([k,l]) => `<button class="ri ${k==='settings'?'bot':''} ${route===k||(k==='settings'&&SUB.includes(route))?'on':''}" data-r="${k}" title="${l}">${svg(k)}<span class="tip">${l}</span></button>`).join('');
  $('#gback').onclick = goBack; $('#gback').classList.toggle('dim', !HIST.length && $('#detail').classList.contains('hidden'));
  document.querySelectorAll('#rail .ri').forEach(b => b.onclick = () => go(b.dataset.r));
  $('#sback').classList.toggle('hidden', !SUB.includes(route));
}
const HIST = []; let goingBack = false;
function goBack() {
  if (!$('#player').classList.contains('hidden')) return closePlayer();
  if (!$('#picker').classList.contains('hidden')) return closePicker();
  if (!$('#trailer').classList.contains('hidden') || !$('#detail').classList.contains('hidden')) return closeModal();
  const prev = HIST.pop(); if (!prev) return toast('Nothing to go back to');
  goingBack = true; try { if (prev.pid) { PL.pid = prev.pid; } go(prev.r); } finally { goingBack = false; }
}
function go(r) { if (!goingBack && route && route !== r) { HIST.push({ r: route, pid: typeof PL !== 'undefined' ? PL.pid : null }); if (HIST.length > 40) HIST.shift(); } closeModal(); route = r; $('#search').value = ''; nav(); render(); $('#view').scrollTop = 0; if (r === 'search') setTimeout(() => $('#search').focus(), 50); }
const card = (it, i) => `<div class="card ${it.type==='tv'?'tv':''}" style="animation-delay:${Math.min(i,12)*40}ms" data-id="${esc(it.id)}" data-pid="${esc(it.pid)}">
  <div class="poster" style="background-image:url('${esc(it.poster||'')}')">${it.poster?'':`<span class="ph">${esc(String(it.name||'?').replace(/[^\p{L}\p{N} ]/gu,'').trim().split(/\s+/).slice(0,2).map(w=>w[0]).join('').toUpperCase())}</span>`}${it.src==='m3u'?'<span class="badge">M3U</span>':''}${watchedItem(it)?'<span class="badge ok">✓ Watched</span>':''}</div>
  <div class="t">${esc(it.name)}</div><div class="s">${esc(it.releaseInfo||it.year||it.group||it.type)}</div></div>`;
const watchedItem = it => it.type === 'movie' && Object.values(prog).some(e => e.done && e.ctx && e.ctx.itemId === it.id);
const find = (id, pid) => { for (const c of catalogs) for (const i of c.items) if (i.id===id && i.pid===pid) return i; return libList().find(i => i.id===id && i.pid===pid); };
function bindCards(root) { root.querySelectorAll('.card').forEach(c => c.onclick = () => openItem(find(c.dataset.id, c.dataset.pid))); }

let heroIdx = 0, heroT, heroList = [];
const hm = rt => { const n = parseInt(rt); if (!n) return ''; return n >= 60 ? Math.floor(n/60) + 'h ' + (n%60) + 'm' : n + 'm'; };
const TYPEL = { movie:'Movie', series:'Series', tv:'Live' };
const genresOf = it => (Array.isArray(it.genres) && it.genres.length ? it.genres : (Array.isArray(it.genre) ? it.genre : [])).slice(0, 2);
const logoOf = it => it.logo || (/^tt\d+/.test(String(it.id)) ? `https://images.metahub.space/logo/medium/${String(it.id).split(':')[0]}/img` : '');
const logoHtml = it => logoOf(it) ? `<img class="hlogo" src="${esc(logoOf(it))}" alt="${esc(it.name)}" onerror="this.replaceWith(Object.assign(document.createElement('h1'),{textContent:this.alt}))">` : `<h1>${esc(it.name)}</h1>`;
const metaHtml = it => [TYPEL[it.type]||it.type, ...genresOf(it), hm(it.runtime), it.releaseInfo||it.year].filter(Boolean).map(x => `<span>${esc(x)}</span>`).join('<i>•</i>')
  + (it.imdbRating ? `<i>•</i><span class="imdb"><b>IMDb</b> ${esc(it.imdbRating)}</span>` : '');
const leftTxt = e => { const m = Math.max(1, Math.round((e.duration - e.time) / 60)); return (m >= 60 ? Math.floor(m/60) + 'h ' + (m%60) + 'm' : m + 'm') + ' left'; };
const libList = () => LS.get('lib', []);
const inLib = it => libList().some(x => x.id === it.id && x.pid === it.pid);
function drawHero() {
  const h = heroList[heroIdx % heroList.length], el = $('#hero'); if (!el || !h) return;
  el.querySelector('.hbg').style.backgroundImage = `url('${(h.background || h.poster || '').replace(/'/g, '%27')}')`;
  const c = el.querySelector('.hin'); c.classList.remove('fade'); void c.offsetWidth; c.classList.add('fade');
  c.innerHTML = `${logoHtml(h)}<div class="hmeta">${metaHtml(h)}</div><p>${esc(h.description || '')}</p><button class="pill" data-hero>View Details</button>`;
  c.querySelector('[data-hero]').onclick = () => openItem(h);
  el.querySelectorAll('.dots i').forEach((d, i) => d.classList.toggle('on', i === heroIdx % heroList.length));
}
/* ---------- appearance: saved on this PC, applied instantly ---------- */
const THEME_DEF = { accent: '#7c5cff', shape: 'round', blur: 18, rad: 18, glow: true, motion: true, poster: 'm' };
const ACCENTS = [['Violet', '#7c5cff'], ['Pink', '#ff4d8d'], ['Cyan', '#22d3ee'], ['Emerald', '#34d399'], ['Amber', '#f59e0b'], ['Crimson', '#ef4444'], ['Sky', '#38bdf8'], ['Lime', '#a3e635']];
const getTheme = () => ({ ...THEME_DEF, ...LS.get('prime.theme', {}) });
function hexHsl(h) { const n = parseInt(h.slice(1), 16), r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; let hh = 0, ss = 0; if (mx !== mn) { const d = mx - mn; ss = l > .5 ? d / (2 - mx - mn) : d / (mx + mn); hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh *= 60; } return [hh, ss * 100, l * 100]; }
function applyTheme(t = getTheme()) {
  const R = document.documentElement, [h, sa, l] = hexHsl(/^#[0-9a-f]{6}$/i.test(t.accent) ? t.accent : THEME_DEF.accent);
  R.style.setProperty('--p1', t.accent); R.style.setProperty('--p2', `hsl(${Math.round(h + 42) % 360} ${Math.round(Math.max(60, sa))}% ${Math.round(Math.min(68, Math.max(55, l)))}%)`);
  R.style.setProperty('--blur', t.blur + 'px'); R.style.setProperty('--rad', t.rad + 'px'); R.style.setProperty('--pmin', { s: '130px', m: '160px', l: '200px' }[t.poster] || '160px');
  R.dataset.shape = t.shape; R.dataset.glow = t.glow ? 'on' : 'off'; R.dataset.motion = t.motion ? 'on' : 'off';
}
applyTheme();
function renderAppearance() {
  const v = $('#view'), head = `<h2><span class="gi g-appearance" style="width:38px;height:38px">${svg('appearance')}</span>Appearance <small>make Prime OSS yours</small></h2>`;
  const paint = () => { const t = getTheme(), isPre = ACCENTS.some(a => a[1] === t.accent);
    v.innerHTML = head + `<div class="apv"><div class="aprev"><button class="sitem sc-providers" tabindex="-1"><span class="gi g-providers">${svg('providers')}</span><span class="stx"><b>Preview</b><small>This is how your cards look</small></span><i class="sarr">\u203A</i></button><div class="apposters"><div class="card"><div class="poster pv1"></div></div><div class="card"><div class="poster pv2"></div></div><div class="card"><div class="poster pv3"></div></div></div></div>
    <div class="panel aps"><h3>Accent color</h3><div class="swatches">${ACCENTS.map(([n, c]) => `<button class="apsw ${t.accent === c ? 'on' : ''}" data-ac="${c}" title="${n}" style="--sw:${c}"></button>`).join('')}<label class="apsw cust ${isPre ? '' : 'on'}" title="Custom color" style="--sw:${t.accent}"><input type="color" id="apc" value="${t.accent}"><span>+</span></label></div></div>
    <div class="panel aps"><h3>Icon shape</h3><div class="shapes">${[['circle', 'Circle'], ['round', 'Rounded'], ['squircle', 'Squircle'], ['hex', 'Hexagon']].map(([k, n]) => `<button class="shp ${t.shape === k ? 'on' : ''}" data-sh="${k}"><span class="gi g-appearance" data-shape-demo="${k}">${svg('appearance')}</span><small>${n}</small></button>`).join('')}</div></div>
    <div class="panel aps"><h3>Glass cards</h3>
      <label class="rng"><span>Blur <b id="bv">${t.blur}px</b></span><input type="range" id="apb" min="0" max="40" value="${t.blur}"></label>
      <label class="rng"><span>Corner roundness <b id="rv">${t.rad}px</b></span><input type="range" id="apr" min="4" max="30" value="${t.rad}"></label>
      <label class="tg"><span>Glow on cards and edges</span><input type="checkbox" id="apg" ${t.glow ? 'checked' : ''}><i></i></label></div>
    <div class="panel aps"><h3>Layout and motion</h3><div class="seg" id="apps"><span>Poster size</span>${[['s', 'Small'], ['m', 'Medium'], ['l', 'Large']].map(([k, n]) => `<button class="${t.poster === k ? 'on' : ''}" data-ps="${k}">${n}</button>`).join('')}</div>
      <label class="tg"><span>Animations and hover effects</span><input type="checkbox" id="apm" ${t.motion ? 'checked' : ''}><i></i></label></div>
    <div class="add"><button class="btn" id="apreset" style="background:#222;box-shadow:none">Reset to default</button></div></div>`;
    const set = p => { LS.set('prime.theme', { ...getTheme(), ...p }); applyTheme(); };
    v.querySelectorAll('[data-ac]').forEach(b => b.onclick = () => { set({ accent: b.dataset.ac }); paint(); });
    $('#apc').oninput = e => { set({ accent: e.target.value }); v.querySelectorAll('.apsw.on').forEach(x => x.classList.remove('on')); e.target.parentNode.classList.add('on'); e.target.parentNode.style.setProperty('--sw', e.target.value); };
    v.querySelectorAll('[data-sh]').forEach(b => b.onclick = () => { set({ shape: b.dataset.sh }); paint(); });
    $('#apb').oninput = e => { set({ blur: +e.target.value }); $('#bv').textContent = e.target.value + 'px'; };
    $('#apr').oninput = e => { set({ rad: +e.target.value }); $('#rv').textContent = e.target.value + 'px'; };
    $('#apg').onchange = e => set({ glow: e.target.checked }); $('#apm').onchange = e => set({ motion: e.target.checked });
    v.querySelectorAll('[data-ps]').forEach(b => b.onclick = () => { set({ poster: b.dataset.ps }); paint(); });
    $('#apreset').onclick = () => { LS.set('prime.theme', {}); applyTheme(); paint(); toast('Appearance reset'); };
  };
  paint();
}
function renderSettings() {
  const t = [['providers','Providers','Addons, M3U lists and TMDB'],['appearance','Appearance','Colors, icon shape and glass'],['updates','Updates','Over-the-air updates'],['about','About','Version and credits'],['contact','Contact developers','Bugs and ideas']];
  $('#view').innerHTML = `<h2>Settings</h2><div class="sgrid">${t.map(([k,a,b]) => `<button class="sitem sc-${k}" data-go="${k}"><span class="gi g-${k}">${svg(k)}</span><span class="stx"><b>${a}</b><small>${b}</small></span><i class="sarr">${'\u203A'}</i></button>`).join('')}</div>`;
  document.querySelectorAll('[data-go]').forEach(b => b.onclick = () => go(b.dataset.go));
}
function render() {
  clearInterval(heroT); nav();
  const v = $('#view'), q = $('#search').value.trim().toLowerCase();
  if (route === 'pl') return renderPlaylist();
  if (route === 'downloads') return renderDownloads();
  if (route === 'providers') return renderProviders();
  if (route === 'appearance') return renderAppearance();
  if (SUB.includes(route)) return renderInfo(route);
  if (route === 'settings') return renderSettings();
  if (route === 'lib') {
    const l = libList();
    v.innerHTML = '<h2>My library <small>saved from the “…” button on a title</small></h2>' + (l.length ? `<div class="grid">${l.map(card).join('')}</div>` : '<div class="empty">Nothing saved yet. Open a title and use the “…” button, then Add to library.</div>');
    return bindCards(v);
  }
  if (route === 'search' && !q) { v.innerHTML = '<div class="empty">Type above to search your providers.</div>'; return; }
  if (q) {
    const all = catalogs.flatMap(c => c.items.map(i => i)), seen = new Set();
    const hits = all.filter(i => (i.name||'').toLowerCase().includes(q) && !seen.has(i.type+i.id) && seen.add(i.type+i.id));
    v.innerHTML = `<h2>Results for “${esc(q)}” <small>${hits.length}</small></h2>` + (hits.length ? `<div class="grid">${hits.slice(0,120).map(card).join('')}</div>` : '<div class="empty">Nothing found in enabled providers.</div>');
    return bindCards(v);
  }
  if (!catalogs.length) { v.innerHTML = '<div class="empty">No content yet. Open <b>Settings → Providers</b> to add an addon or an M3U list.</div>'; return; }
  const list = route === 'home' ? catalogs.filter(c => !c.search) : catalogs.filter(c => c.type === route);
  let html = '';
  if (route === 'home') {
    const seen = new Set(); heroList = catalogs.filter(c => c.type !== 'tv').flatMap(c => c.items.slice(0, 6)).filter(i => i.background && !seen.has(i.id) && seen.add(i.id)).slice(0, 7);
    if (heroList.length) html += `<div class="hero2" id="hero"><div class="hbg"></div><div class="hin"></div><div class="dots">${heroList.map((_, i) => `<i data-i="${i}"></i>`).join('')}</div></div>`;
    const cw = Object.entries(prog).filter(([, e]) => !e.done && e.time > 10).sort((a, b) => b[1].updated - a[1].updated).slice(0, 20);
    if (cw.length) html += `<h2>Continue Watching</h2><div class="row">${cw.map(([k, e], i) => `<div class="cwc" style="animation-delay:${i*40}ms" data-cw="${esc(k)}"><div class="cwimg" style="background-image:url('${esc(e.ctx?.background||e.ctx?.poster||'')}')"><span class="left">${leftTxt(e)}</span><b class="cwt">${esc(e.ctx?.name||e.title)}</b><div class="pbarmini"><i style="width:${Math.round(e.time/e.duration*100)}%"></i></div></div></div>`).join('')}</div>`;
  }
  html += list.map(c => `<h2>${esc(c.title)} <small>${esc(c.sub)}</small></h2><div class="row">${c.items.slice(0, route==='home'?40:60).map(card).join('')}</div>`).join('');
  v.innerHTML = html || '<div class="empty">Nothing here yet. Enable a provider that has this content.</div>';
  bindCards(v);
  v.querySelectorAll('[data-cw]').forEach(c => { const k = c.dataset.cw; let t, long = false;
    c.onclick = () => { if (long) { long = false; return; } const e = prog[k]; if (e) play(e.url, e.title, e.ctx); };
    c.oncontextmenu = ev => { ev.preventDefault(); cwMenu(k); };
    c.onpointerdown = () => { long = false; t = setTimeout(() => { long = true; cwMenu(k); }, 550); };
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(n => c.addEventListener(n, () => clearTimeout(t))); });
  if (route === 'home' && heroList.length) {
    heroIdx = Math.min(heroIdx, heroList.length - 1); drawHero();
    $('#hero').querySelectorAll('.dots i').forEach(d => d.onclick = () => { heroIdx = +d.dataset.i; drawHero(); });
    heroT = setInterval(() => { if (document.getElementById('hero') && $('#detail').classList.contains('hidden')) { heroIdx = (heroIdx + 1) % heroList.length; drawHero(); } }, 8000);
  }
}
function cwMenu(k) {
  const e = prog[k]; if (!e) return; const m = $('#cwmenu'), c = e.ctx || {};
  m.innerHTML = `<div class="cwbox"><div class="cwimg big" style="background-image:url('${esc(c.background||c.poster||'')}')"><span class="left">${leftTxt(e)}</span><b class="cwt">${esc(c.name||e.title)}</b><div class="pbarmini"><i style="width:${Math.round(e.time/e.duration*100)}%"></i></div></div>
    <div class="cwn">${esc(c.name||e.title)}</div><div class="cws">${esc(TYPEL[c.type]||'Movie')}</div>
    <div class="cwlist"><button data-a="d">Go to details<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.1"/></svg></button>
    <button data-a="s">Start from beginning<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 12a8 8 0 1 0 2.6-5.9"/><path d="M4 4v5h5"/></svg></button>
    <button data-a="w">Mark as watched<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></button>
    <button data-a="r" class="red">Remove<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13"/></svg></button></div></div>`;
  m.classList.remove('hidden');
  const close = () => m.classList.add('hidden'), del = () => { delete prog[k]; fetch('/api/progress?key=' + encodeURIComponent(k), { method:'DELETE' }).catch(() => {}); };
  m.onclick = ev => { if (ev.target === m) close(); };
  m.querySelectorAll('[data-a]').forEach(b => b.onclick = () => { const a = b.dataset.a; close();
    if (a === 'd') openItem(find(c.itemId, c.pid) || { id:c.itemId, type:c.type === 'tv' ? 'tv' : c.type, name:c.name, poster:c.poster, background:c.background, pid:c.pid, src: String(c.itemId).startsWith('tmdb:') ? 'tmdb' : (c.id ? 'addon' : 'm3u') });
    else if (a === 's') { del(); play(e.url, e.title, e.ctx); }
    else if (a === 'w') { const n = { ...e, done:true, time:0 }; prog[k] = { ...n, updated:Date.now() }; fetch('/api/progress', { method:'PUT', body:JSON.stringify({ key:k, entry:n }) }).catch(() => {}); render(); toast('Marked as watched'); }
    else { del(); render(); toast('Removed'); } });
}

const isPortalUrl = u => /^https?:\/\/[^/?#]+\/?(?:c\/?|portal\.php|player_api\.php)?$/i.test(String(u).trim());
function renderProviders() {
  const v = $('#view');
  v.innerHTML = `<h2>Providers <small>switch any provider on or off · Prime OSS v${esc(APPV)}</small></h2>` +
    providers.map((p,i) => `<div class="panel prov"><span class="gi g-${p.kind==='m3u'?'tv':'providers'}">${svg(p.kind==='m3u'?'tv':'providers')}</span>
      <div class="n"><b>${esc(p.name)}</b><span>${p.kind==='m3u'?'M3U list':'Addon'} · ${esc(p.pasted?'pasted / local file':p.url)}</span></div>
      <div class="sw ${p.on?'on':''}" data-i="${i}"></div><button class="x" data-del="${i}" title="Remove">✕</button></div>`).join('') +
    `<div class="panel"><b>Add a Stremio / Nuvio addon</b><div class="add"><input id="aurl" placeholder="https://…/manifest.json"><button class="btn" id="aadd">Add addon</button></div></div>
     <div class="panel"><b>Add your M3U list as a provider</b><div class="add"><input id="mname" placeholder="Name (e.g. My IPTV)" style="max-width:220px"><input id="murl" placeholder="M3U URL (http…)"><button class="btn" id="madd">Add M3U</button></div>
     <div class="add"><input type="file" id="mfile" accept=".m3u,.m3u8,.txt"><button class="btn ghost" id="msample">Load sample list</button></div>
     <div style="color:var(--dim);font-size:12px;margin-top:8px">M3U Plus is supported (tvg-id, tvg-name, tvg-logo, group-title, #EXTVLCOPT headers, URL|Header=value). Live, movies and series are told apart automatically and shown by group.</div></div>
     <div class="panel"><b>Xtream Codes login</b> <span style="color:var(--dim);font-size:13px">· builds the get.php?type=m3u_plus link for you</span><div class="add"><input id="xsrv" placeholder="http://server:port"><input id="xusr" placeholder="Username" style="max-width:170px"><input id="xpwd" type="password" placeholder="Password" style="max-width:170px"><button class="btn" id="xadd">Add</button></div></div>
     <div class="panel"><b>TMDB catalog</b> <span style="color:var(--dim);font-size:13px">${cfg.tmdbKeySet?'· key saved':'· free key from themoviedb.org/settings/api'}</span><div class="add"><input id="tkey" type="password" placeholder="TMDB API key or read access token"><button class="btn" id="tsave">${cfg.tmdbKeySet?'Replace key':'Save key'}</button></div></div>
     <div class="panel" style="color:var(--dim);font-size:13px">Control website: open <b>http://127.0.0.1:7777/admin</b> (or the Wi-Fi address shown there) to manage everything from a browser.</div>
     <div class="panel" style="color:var(--dim);font-size:13px">Tip: addons that give streams (e.g. ones that list direct video links) show up in the “Watch” list of any title. Torrent-only streams are not playable yet.</div>`;
  v.querySelectorAll('.sw').forEach(s => s.onclick = () => { const p = providers[s.dataset.i]; p.on = !p.on; s.classList.toggle('on', p.on); save(); chips();   // instant: flip, save and update in the background, no reload
    if (!p.on) { catalogs = catalogs.filter(c => c.provider !== p); softRender(); return; }
    hydrate(p); const c = cacheLoad(p); if (c && c.length) { catalogs.push(...c); sortCats(); softRender(); }
    refreshProvider(p); });
  v.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { providers.splice(b.dataset.del,1); save(); loadAll().then(()=>renderProviders()); });
  $('#aadd').onclick = async () => {
    let u = $('#aurl').value.trim().replace(/^stremio:\/\//,'https://'); if (!u) return;
    try { const m = await jget(u); providers.push({ id:'a'+Date.now(), kind:'addon', name:m.name||'Addon', url:u, on:true }); save(); toast('Added '+(m.name||'addon')); await loadAll(); renderProviders(); }
    catch (e) { toast('Could not read that addon manifest' + (e && /^\d{3}$/.test(e.message) ? ' (HTTP ' + e.message + ')' : '') + '. Check the link.'); }
  };
  $('#tsave').onclick = async () => { const k = $('#tkey').value.trim(); if (!k) return; await fetch('/api/config', { method:'PUT', body: JSON.stringify({ tmdbKey:k }) }); await pullConfig(); toast('TMDB key saved'); await loadAll(); renderProviders(); };
  const addM3U = async (p) => { providers.push(p); save(); toast('Added '+p.name); await loadAll(); renderProviders(); };
  $('#madd').onclick = () => { const u=$('#murl').value.trim(); if (/[?&]mac=|\/stalker_portal/i.test(u)) return toast('MAC / Stalker portals are not supported. Use an M3U link or the Xtream Codes login.'); if (u && isPortalUrl(u)) return toast('That is a portal address, not a playlist. Use the Xtream Codes login below with your username and password.'); if(u) addM3U({ id:'m'+Date.now(), kind:'m3u', name:$('#mname').value.trim()||'My M3U', url:u, on:true }); };
  $('#mfile').onchange = e => { const f=e.target.files[0]; if(!f) return; f.text().then(t => addM3U({ id:'m'+Date.now(), kind:'m3u', name:f.name.replace(/\.\w+$/,''), text:t, pasted:true, url:'', on:true })); };
  $('#xadd').onclick = () => { let sv = $('#xsrv').value.trim(), u = $('#xusr').value.trim(), pw = $('#xpwd').value; if (!sv || !u || !pw) return toast('Fill in server, username and password'); if (!/^https?:\/\//i.test(sv)) sv = 'http://' + sv;
    try { sv = new URL(sv).origin; } catch { return toast('That server address is not valid. Use http://host:port'); }   // drop /c/, /player_api.php, /get.php and so on
    addM3U({ id:'m'+Date.now(), kind:'m3u', name:'Xtream · ' + u, url:`${sv}/get.php?username=${encodeURIComponent(u)}&password=${encodeURIComponent(pw)}&type=m3u_plus&output=ts`, on:true }); };
  $('#msample').onclick = async () => addM3U({ id:'m'+Date.now(), kind:'m3u', name:'Sample list', text:await (await fetch('/sample.m3u')).text(), pasted:true, url:'', on:true });
}

/* ---------- updates / about / contact ---------- */
const CONTACT = { phone:'+213 663 896 728', wa:'https://wa.me/213663896728' };
const openExt = async u => { try { const r = await (await fetch('/api/open', { method:'POST', body: JSON.stringify({ url:u }) })).json(); if (r.ok) return; } catch {} window.open(u, '_blank'); };
async function renderInfo(which) {
  const v = $('#view'), head = (k,t,s) => `<h2><span class="gi g-${k}" style="width:38px;height:38px">${svg(k)}</span>${t} <small>${s||''}</small></h2>`;
  if (which === 'about') {
    const s = await lget('/api/status').catch(() => ({}));
    v.innerHTML = head('about','About Prime OSS') + `<div class="panel"><img src="logo.svg" alt="" style="width:52px;height:52px;border-radius:13px;vertical-align:middle;margin-right:10px"><b>Prime OSS</b> — one place for your movies, series and live TV. Plug in Stremio/Nuvio-style addons, your own M3U lists and the TMDB catalog, and switch each source on or off.<div class="muted" style="margin-top:12px;color:var(--dim)">App v${esc(s.shell||'?')} · content v${esc(s.content||'?')}${s.content && s.shell && s.content !== s.shell ? ' · updated over the air ✓' : ''}</div>
      <div class="add" style="margin-top:14px"><button class="btn" id="ucheck2">Check for updates</button><button class="btn" id="urestart2" style="display:none">Restart to update</button></div><div id="umsg" style="color:var(--dim);margin-top:10px;font-size:13px"></div></div>
      <div class="panel" style="color:var(--dim);font-size:13px">This product uses the TMDB API but is not endorsed or certified by TMDB. Prime OSS does not host or provide any media; it plays what your own providers supply.</div>`;
    $('#ucheck2').onclick = () => updRun(true);
  } else if (which === 'contact') {
    v.innerHTML = head('contact','Contact developers') + `<div class="panel"><b>WhatsApp</b><div style="margin:6px 0 10px">${esc(CONTACT.phone)}</div><button class="btn" id="cwa">Open WhatsApp chat</button><div class="muted" style="color:var(--dim);font-size:12px;margin-top:8px">${esc(CONTACT.wa)}</div></div>
      <div class="panel"><b>Report a bug or request a feature</b><div style="color:var(--dim);margin-top:6px">Message the developers on WhatsApp with what you did and what you expected. Include the version shown in About (App v${esc(APPV)}).</div></div>`;
    $('#cwa').onclick = () => openExt(CONTACT.wa);
  } else {
    v.innerHTML = head('updates','Updates','over-the-air, signed') + '<div class="spin"></div>';
    const s = await lget('/api/status').catch(() => ({}));
    v.innerHTML = head('updates','Updates','over-the-air, signed') + `<div class="panel"><b>Installed</b><div style="color:var(--dim);margin-top:4px">App v${esc(s.shell)} · content v${esc(s.content)}</div></div>
      <div class="panel"><b>Update feed</b><div class="add"><input id="uurl" placeholder="https://…/update.json" value="${esc(cfg.updateUrl||'')}"><button class="btn ghost" id="usave">Save</button></div>
      <div class="add"><button class="btn" id="ucheck">Check for updates</button><button class="btn" id="uapply" style="display:none">Install update</button></div><div id="umsg" style="color:var(--dim);margin-top:10px;font-size:13px"></div></div>`;
    $('#usave').onclick = async () => { await fetch('/api/config', { method:'PUT', body: JSON.stringify({ updateUrl: $('#uurl').value.trim() }) }); await pullConfig(); toast('Saved'); };
    $('#ucheck').onclick = async () => { $('#umsg').textContent = 'Checking…'; try { const u = await lget('/api/update/check'); $('#umsg').textContent = u.needsReinstall ? `v${u.version} needs a new installer/download.` : u.newer ? `Update available: v${u.version}${u.notes?' · '+u.notes:''}` : 'You are up to date.'; $('#uapply').style.display = u.newer && !u.needsReinstall ? '' : 'none'; } catch (e) { $('#umsg').textContent = 'Could not check: ' + e.message; } };
    $('#uapply').onclick = () => updRun(true);
  }
}

/* ---------- detail ---------- */
async function getMeta(it) {
  if (it.src === 'm3u') return enrichLocal(it);
  if (it.src === 'tmdb') {
    const kind = it.type === 'movie' ? 'movie' : 'tv', raw = it.id.split(':')[2];
    const d = await tm(`/${kind}/${raw}`, { append_to_response:'external_ids,credits,videos' }).catch(() => null); if (!d) return it;
    const imdb = d.external_ids?.imdb_id || d.imdb_id || '';
    const m = { ...it, genres:(d.genres||[]).map(g => g.name), runtime:(d.runtime||(d.episode_run_time||[])[0]) ? (d.runtime||d.episode_run_time[0]) + ' min' : '', streamId:imdb, noImdb:!imdb, trailerIds:((d.videos||{}).results||[]).filter(v => v.site==='YouTube' && v.type==='Trailer').map(v => v.key),
      castList:((d.credits||{}).cast||[]).slice(0,24).map(p => ({ name:p.name, role:p.character, photo:p.profile_path ? IMG+'w185'+p.profile_path : '' })) };
    if (kind === 'tv') {
      const nums = (d.seasons||[]).map(s => s.season_number).filter(n => n > 0);
      const seas = await Promise.all(nums.map(n => tm(`/tv/${raw}/season/${n}`).catch(() => null)));
      m.videos = seas.filter(Boolean).flatMap(s => (s.episodes||[]).map(e => ({ season:e.season_number, episode:e.episode_number, title:e.name, id:`${imdb}:${e.season_number}:${e.episode_number}` })));
    }
    return m;
  }
  if (it.src === 'xtream') return xtreamSeriesMeta(it);
  const ser = it.type === 'series' || it.type === 'anime' || it.type === 'other', hasEps = m => (m.videos || []).length > 0;
  let best = null;
  for (const p of providers.filter(p => p.on && p.kind==='addon' && p.manifest)) {
    const r = (p.manifest.resources||[]).find(x => (x.name||x)==='meta');
    if (!r) continue;
    if (r.types && !r.types.includes(it.type)) continue;
    if (r.idPrefixes && !r.idPrefixes.some(x => String(it.id).startsWith(x))) continue;
    for (const ty of (it.type === 'other' ? ['other', 'series', 'movie'] : [it.type])) try { const j = await jget(`${base(p)}/meta/${ty}/${encodeURIComponent(it.id)}.json`); if (j.meta) { const mm = { ...it, ...j.meta, src:'addon', pid:it.pid }; const cn = (j.meta.app_extras && j.meta.app_extras.cast) || (j.meta.cast || []).map(n => (typeof n === 'string' ? { name:n } : n)); mm.castList = cn.map(c => ({ name:c.name, role:c.character || c.role || '', photo:c.photo || '' })); if (!best) best = mm; if (!ser || hasEps(mm)) return mm; break; } } catch {}
  }
  if (ser && !(best && hasEps(best))) {   // the catalog's meta has no episodes: ask Cinemeta (free, public) by IMDb id
    const imdb = String(it.id).split(':')[0];
    if (/^tt\d+$/.test(imdb)) try { const j = await jget(`https://v3-cinemeta.strem.io/meta/series/${imdb}.json`);
      if (j.meta && hasEps(j.meta)) { const b = best || { ...it }; return { ...j.meta, ...Object.fromEntries(Object.entries(b).filter(([k, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length))), videos:j.meta.videos, castList:b.castList || (j.meta.cast || []).map(n => ({ name:n })) }; } } catch {}
  }
  const cur = best || it, nonImdb = !/^tt\d+/.test(String(it.id));
  if (nonImdb && ['series', 'movie', 'other'].includes(it.type) && (it.type === 'movie' ? !(cur.castList || []).length : !hasEps(cur))) {   // addon with its own ids and thin meta: borrow episodes, cast, logo, trailers by title
    return matchOnline(it, cur, { id: it.id, pid: it.pid, src: 'addon', type: it.type, localName: it.name });
  }
  if (best) return best;
  return it;
}
/* Sources: every addon is asked in parallel with a short timeout, results stream in as each answers, jobs are cached per title/episode and can be prefetched. */
const SCACHE = new Map(), STREAM_MS = 30000, SCACHE_TTL = 10 * 60 * 1000;
const sKey = (type, id, extra) => type + '|' + id + '|' + (extra || []).join(',');
const trackersOf = s => (s.sources || []).filter(x => /^tracker:/i.test(x)).map(x => x.slice(8)).slice(0, 80);
const torrentUrl = o => location.origin + '/api/torrent/stream?ih=' + encodeURIComponent(o.infoHash) + (Number.isInteger(o.fileIdx) ? '&idx=' + o.fileIdx : '') + (o.trackers && o.trackers.length ? '&tr=' + encodeURIComponent(o.trackers.join(',')) : '') + (o.peers && o.peers.length ? '&px=' + encodeURIComponent(o.peers.join(',')) : '');
const mkStream = (p, s0) => { const o = mkStream0(p, s0); if (o.torrent && o.infoHash && caps.torrent) { o.trackers = trackersOf(s0); o.peers = (s0.sources || []).filter(x => /^peer:/i.test(x)).map(x => x.slice(5)).slice(0, 25); o.url = torrentUrl(o); } return o; };
const mkStream0 = (p, s) => { const bh = s.behaviorHints || {}; return { from: p.name, name: s.name || '', title: s.title || s.description || bh.filename || '', torrent: !(s.url && !/^magnet:/i.test(s.url)) && (!!s.infoHash || /^magnet:/i.test(s.url || '') || /^magnet:/i.test(s.externalUrl || '')), url: /^magnet:/i.test(s.url || '') ? '' : s.url, infoHash: s.infoHash, fileIdx: s.fileIdx, sources: s.sources, keys: Object.keys(s).join(', '), headers: bh.proxyHeaders && bh.proxyHeaders.request, notWebReady: !!bh.notWebReady, size: bh.videoSize }; };
async function streamFetch(u) {   // every addon gets its own timer and its own connection: direct to the addon host first (the browser allows 6 connections per host, so going through one local proxy made addons wait in line), local proxy only if the direct call is blocked
  const c = new AbortController(), t = setTimeout(() => c.abort(), STREAM_MS);
  try {
    let r; try { r = await fetch(u, { signal: c.signal }); } catch (e) { if (e.name === 'AbortError') throw e; r = await fetch(px(u), { signal: c.signal }); }
    if (!r.ok) throw new Error(r.status); return await r.json();
  } finally { clearTimeout(t); } }
function streamJob(type, id, title, extra) {
  const k = sKey(type, id, extra), c = SCACHE.get(k);
  if (c && Date.now() - c.t < (c.done && !c.out.length ? (c.errs.length ? 0 : 15000) : SCACHE_TTL)) return c;   // an empty or failed answer is not kept long
  const job = { t: Date.now(), out: [], errs: [], done: false, subs: new Set(), t0: Date.now(), firstAt: 0 };
  const notify = () => job.subs.forEach(f => { try { f(job); } catch {} });
  const add = (p, j) => { (j.streams || []).forEach(s => { const o = mkStream(p, s); if (o.url && job.out.some(x => x.url === o.url && x.from === o.from)) return; job.out.push({ ...o, ms: Date.now() - job.t0 }); }); if (job.out.length && !job.firstAt) job.firstAt = Date.now() - job.t0; notify(); };
  const addons = providers.filter(p => p.on && p.kind === 'addon' && p.manifest), tasks = [], tried = new Set();
  const ask = (p, tp, sid) => { const k = p.id + '|' + tp + '|' + sid; if (tried.has(k)) return; tried.add(k);
    tasks.push(streamFetch(`${base(p)}/stream/${tp}/${encodeURIComponent(sid)}.json`).then(j => add(p, j)).catch(e => { job.errs.push({ from: p.name, msg: e.name === 'AbortError' ? 'no answer in ' + STREAM_MS / 1000 + 's' : 'HTTP ' + e.message }); notify(); })); };
  const imdbLike = s => /^tt\d+/.test(String(s));
  addons.forEach(p => {
    const r = (p.manifest.resources || []).find(x => (x.name || x) === 'stream'); if (!r) return;
    const types = r.types || p.manifest.types, pre = r.idPrefixes || p.manifest.idPrefixes;
    const ids = [{ type, id }, ...(extra || []).map(e => typeof e === 'string' ? { type, id: e } : e)];
    ids.forEach(({ type: tp, id: sid }) => {
      if (!sid || (pre && !pre.some(x => String(sid).startsWith(x)))) return;
      const tps = imdbLike(sid) ? [tp] : [...new Set([tp, 'other'])];   // an addon's own ids (not tt…) work under whichever type it declares
      tps.forEach(t2 => { if (imdbLike(sid) && types && !types.includes(t2)) return; ask(p, t2, sid); });
    });
  });
  if (type === 'movie') { const t = (title || '').toLowerCase();   // M3U movies matching by title: instant
    for (const p of providers.filter(p => p.on && p.kind === 'm3u')) for (const i of (m3uData[p.id] || []).filter(i => i.type === 'movie' && t && i.name.toLowerCase().includes(t))) job.out.push({ from: p.name + ' (M3U)', title: i.name, url: i.url, headers: i.headers, ms: 0 }); }
  job.promise = Promise.all(tasks).then(() => { job.done = true; job.total = Date.now() - job.t0; notify(); });
  if (!tasks.length) { job.done = true; job.total = 0; }
  SCACHE.set(k, job); if (SCACHE.size > 60) SCACHE.delete(SCACHE.keys().next().value);
  return job;
}
const prefetchStreams = (type, id, title, extra) => { try { streamJob(type, id, title, extra); } catch {} };
async function getStreams(type, id, title, extra) { const j = streamJob(type, id, title, extra); await j.promise; return j.out; }
/* ---------- detail page (Nuvio-style) ---------- */
const initials = n => String(n).split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
function castRow(list) {
  if (!list || !list.length) return '';
  return `<h3>Cast</h3><div class="crow">${list.slice(0, 24).map(c => `<div class="cm"><div class="cav" style="${c.photo ? `background-image:url('${esc(c.photo)}')` : ''}">${c.photo ? '' : esc(initials(c.name))}</div><b>${esc(c.name)}</b><small>${esc(c.role || '')}</small></div>`).join('')}</div>`;
}
function trailerRow(x) {
  const ids = [...new Set([...(x.trailerStreams || []).map(t => t.ytId), ...(x.trailers || []).map(t => t.source), ...(x.trailerIds || [])].filter(Boolean))].slice(0, 6);
  if (!ids.length) return '';
  return `<h3>Trailers</h3><div class="crow">${ids.map((id, i) => `<div class="tr" data-yt="${esc(id)}"><div class="timg" style="background-image:url('https://img.youtube.com/vi/${esc(id)}/mqdefault.jpg')"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="#fff"/></svg></div><small>Trailer ${i + 1}</small></div>`).join('')}</div>`;
}
function playTrailer(id) {
  const m = $('#trailer'); m.innerHTML = `<div class="tbox"><button class="rb" id="tx">${svg('back')}</button><iframe allow="autoplay; encrypted-media; fullscreen" allowfullscreen src="https://www.youtube.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0"></iframe><a href="https://www.youtube.com/watch?v=${encodeURIComponent(id)}" target="_blank" rel="noopener">Open on YouTube</a></div>`;
  m.classList.remove('hidden'); const c = () => { m.classList.add('hidden'); m.innerHTML = ''; }; $('#tx').onclick = c; m.onclick = e => { if (e.target === m) c(); };
}
async function tmdbPeople(x) { // free photos need the user's TMDB key; names come from the addon either way
  if (!providers.some(p => p.kind === 'tmdb' && p.on)) return null;
  try {
    let kind = x.type === 'movie' ? 'movie' : 'tv', id = String(x.id).startsWith('tmdb:') ? String(x.id).split(':')[2] : null;
    if (!id) { const f = await tm('/find/' + String(x.id).split(':')[0], { external_source:'imdb_id' }); const r = (kind === 'movie' ? f.movie_results : f.tv_results) || []; if (!r[0]) return null; id = r[0].id; }
    const c = await tm(`/${kind}/${id}/credits`);
    return (c.cast || []).slice(0, 24).map(p => ({ name:p.name, role:p.character, photo:p.profile_path ? IMG + 'w185' + p.profile_path : '' }));
  } catch { return null; }
}
async function openItem(it) {
  if (!it) return;
  const d = $('#detail'); d.classList.remove('hidden'); d.scrollTop = 0; document.body.classList.add('indetail');
  let x = it, extra = '';
  const key = () => x.streamId || x.id;
  const streamArgs = () => (x.origId && x.origId !== (x.streamId || x.id)) ? [x.origType || x.type, x.origId, (x.streamId || x.matched) ? [{ type: x.type, id: x.streamId || x.matched }] : null] : [x.type, x.streamId || x.id, null];   // ask the addon with its own id first, then the matched imdb id
  const resume = () => { const e = prog[key()]; return e && !e.done && e.time > 10 ? e : null; };
  const draw = (list) => {
    const bg = x.background || x.poster || '';
    d.innerHTML = `<div class="dbg ${x.type==='tv'?'tvbg':''}" style="background-image:url('${esc(bg)}')"></div><div class="dshade"></div>
    <button class="rb dback" id="dback" title="Back (Esc)">${svg('back')}</button>
    <div class="dc">${logoHtml(x)}
      <div class="dmeta">${[x.releaseInfo||x.year, hm(x.runtime) || x.runtime].filter(Boolean).map(t => `<b>${esc(t)}</b>`).join('')}${x.imdbRating ? `<span class="imdb"><b>IMDb</b> ${esc(x.imdbRating)}</span>` : ''}</div>
      <div class="dgen">${esc((x.genres || x.genre || []).join(' · '))}</div>
      <p class="ddesc">${esc(x.description || '')}</p>
      <div class="dact"><button class="pill wide" id="dplay"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg><span id="dplayl">${resume() ? 'Resume' : 'Play'}</span></button>
        <div class="mw"><button class="rb" id="dmore" title="More">${svg('dots')}</button><div id="dmenu" class="hidden"></div></div></div>
      <div id="dcast">${castRow(x.castList)}</div>${trailerRow(x)}<div id="dlist">${list || ''}</div></div>`;
    $('#dback').onclick = closeModal;
    d.querySelectorAll('[data-yt]').forEach(t => t.onclick = () => playTrailer(t.dataset.yt));
    $('#dmore').onclick = ev => { ev.stopPropagation(); const mn = $('#dmenu'); const lib = inLib(x);
      mn.innerHTML = `<button data-a="l">${lib ? 'Remove from library' : 'Add to library'}</button>${x.type === 'movie' ? '<button data-a="w">Mark as watched</button>' : ''}${resume() ? '<button data-a="s">Start from beginning</button>' : ''}`;
      mn.classList.toggle('hidden'); mn.querySelectorAll('button').forEach(b => b.onclick = () => { mn.classList.add('hidden'); const a = b.dataset.a;
        if (a === 'l') { const l = libList().filter(i => !(i.id === x.id && i.pid === x.pid)); if (!lib) l.unshift({ id:x.id, pid:x.pid, type:x.type, name:x.name, poster:x.poster, background:x.background, logo:x.logo, releaseInfo:x.releaseInfo, src:x.src, imdbRating:x.imdbRating, description:x.description, genres:x.genres, runtime:x.runtime, url:x.url, group:x.group }); LS.set('lib', l); toast(lib ? 'Removed from library' : 'Added to library'); }
        else if (a === 'w') { const n = { title:x.name, url:'', ctx:{ type:x.type, id:key(), name:x.name, poster:x.poster, background:x.background, itemId:x.id, pid:x.pid }, time:0, duration:1, done:true }; prog[key()] = { ...n, updated:Date.now() }; fetch('/api/progress', { method:'PUT', body:JSON.stringify({ key:key(), entry:n }) }).catch(() => {}); toast('Marked as watched'); }
        else { delete prog[key()]; fetch('/api/progress?key=' + encodeURIComponent(key()), { method:'DELETE' }).catch(() => {}); toast('Will start from the beginning'); draw(list); wire(); } }); };
  };
  draw('<div class="spin"></div>');
  x = await getMeta(it);
  const epState = v => { const e = prog[v.id || v.url]; return e ? (e.done ? '✓ watched' : e.time > 10 ? 'resume ' + fmt(e.time) : '') : (v.url ? 'M3U' : ''); };
  const mkCtx = (type, id, direct, ep) => ({ type, id: direct ? null : id, name: x.name, poster: x.poster, background: x.background, itemId: x.id, pid: x.pid, ...(ep ? { ep: { s: ep.season, e: ep.episode, id: ep.id || ep.url } } : {}) });
  const pick = (type, id, title, direct, dh, res, alt, ep) => {
    const ctx = mkCtx(type, id, direct, ep);
    if (direct) return play(direct, title, ctx, { headers: dh });   // M3U / direct link: a single source, no list needed
    openPicker({ type, id, title, ctx, resume: res, altIds: alt });
  };
  const resEp = v => { const e = prog[v.id || v.url]; return e && !e.done && e.time > 10 ? e : null; };
  let listHtml = '<div id="strs"></div>', wire;
  if (Array.isArray(x.videos)) x.videos = x.videos.map(v => ({ ...v, season:+(v.season ?? 1), episode:+(v.episode ?? v.number ?? 0) || undefined })).filter(v => v.id || v.url);
  const isSeries = (x.type === 'series' || x.type === 'anime' || (x.videos || []).some(v => v.season > 0)) && (x.videos || []).length;
  let cur, seasons, epsOf, bsCur = () => cur;
  if (isSeries) {
    seasons = [...new Set(x.videos.map(v => v.season))].sort((a, b) => a - b).filter(s => s > 0 || x.videos.every(v => v.season === 0));
    const lastW = x.videos.filter(v => { const e = prog[v.id || v.url]; return e && !e.done && e.time > 10; })[0];
    cur = lastW ? lastW.season : seasons[0];
    epsOf = s => x.videos.filter(v => v.season === s).sort((a, b) => (a.episode || 0) - (b.episode || 0));
  }
  const epTitle = v => x.name + ' ' + (v.title || v.name || '');
  const dt = r => { const t = Date.parse(r); return t ? new Date(t).toLocaleDateString([], { year:'numeric', month:'short', day:'numeric' }) : ''; };
  const epRowHtml = (v, i) => { const e = prog[v.id||v.url] || {}, pc = e.duration && e.time ? Math.min(100, e.time / e.duration * 100) : 0, fut = Date.parse(v.released) > Date.now();
    return `<div class="item ep ${e.done?'watched':''} ${fut?'future':''}" data-i="${i}"><div class="epimg" style="${v.thumbnail||v.thumb ? `background-image:url('${esc(v.thumbnail||v.thumb)}')` : ''}"><span>${v.episode||i+1}</span>${pc && !e.done ? `<i style="width:${pc}%"></i>` : ''}</div>
    <div class="epm"><b>${v.episode||i+1}. ${esc(v.title||v.name||'Episode ' + (v.episode||i+1))}</b><em>${[dt(v.released||v.firstAired), v.runtime].filter(Boolean).map(esc).join(' · ')}${fut ? ' · not out yet' : ''}</em>${v.overview||v.description ? `<p>${esc(v.overview||v.description)}</p>` : ''}</div><small>${epState(v)}</small></div>`; };
  const sortedAll = () => isSeries ? x.videos.filter(v => v.season > 0 || seasons.every(s => s === 0)).sort((a, b) => a.season - b.season || (a.episode||0) - (b.episode||0)) : [];
  const nextUp = () => { const all = sortedAll(); let li = -1; all.forEach((v, i) => { if ((prog[v.id||v.url]||{}).done) li = i; });
    return all.find(v => { const e = prog[v.id||v.url]; return e && !e.done && e.time > 10; }) || all.slice(li + 1).find(v => !(Date.parse(v.released) > Date.now())) || all.find(v => !(prog[v.id||v.url]||{}).done) || all[0]; };
  const goEp = v => pick('series', v.id, epTitle(v), v.url, v.headers, resEp(v), v.altId ? [v.altId] : null, v);
  const pfEp = v => { if (v && !v.url) prefetchStreams('series', v.id, epTitle(v), v.altId ? [v.altId] : null); };
  if (isSeries) pfEp(nextUp()); else if (!x.url) { const sa = streamArgs(); prefetchStreams(sa[0], sa[1], x.name, sa[2]); }   // warm the cache while the page is open
  document.addEventListener('mouseover', function ph(e) { const r = e.target.closest && e.target.closest('.item.ep'); if (!r) return; if ($('#detail').classList.contains('hidden') && $('#picker').classList.contains('hidden')) return document.removeEventListener('mouseover', ph); const lst = isSeries ? (r.closest('.beps') ? epsOf(bsCur()) : epsOf(cur)) : []; pfEp(lst[r.dataset.i]); });
  const openBrowser = () => {   // season chips + the full episode list; picking an episode opens its source picker
    const p = $('#picker'); ++pickGen; p.classList.remove('hidden'); let bs = isSeries ? (nextUp() || {}).season ?? cur : 1; bsCur = () => bs;
    const draw = () => {
      const nx = isSeries ? nextUp() : null, eps = isSeries ? epsOf(bs) : [];
      p.innerHTML = `<div class="pbox wide"><div class="phead"><div><h3>${esc(x.name)}</h3><small>Choose a season and an episode</small></div><button class="rb" id="pkx" title="Close (Esc)">✕</button></div><div class="pbody">
        ${nx ? `<div class="srow resume" data-n><span class="sq">▶</span><div class="sm"><b>${resEp(nx) ? 'Resume' : 'Play next'} · S${nx.season}:E${nx.episode || '?'}</b><small>${esc(nx.title || nx.name || '')}</small></div></div>` : ''}
        ${isSeries ? `<div class="seasons">${seasons.map(s => `<span class="chip ${s===bs?'on':''}" data-bs="${s}">${s === 0 ? 'Specials' : 'Season ' + s}</span>`).join('')}</div><div class="beps">${eps.map(epRowHtml).join('')}</div>`
        : `<div class="pnote2">No episode list from this provider. Enter the season and episode you want.</div><div class="mansel">Season <input id="msn" type="number" min="1" value="1"> Episode <input id="men" type="number" min="1" value="1"><button class="pill" id="mgo">Find sources</button></div>`}</div></div>`;
      $('#pkx').onclick = closePicker; p.onclick = e => { if (e.target === p) closePicker(); };
      const n = p.querySelector('[data-n]'); if (n) n.onclick = () => goEp(nx);
      p.querySelectorAll('[data-bs]').forEach(c => c.onclick = () => { bs = +c.dataset.bs; draw(); });
      p.querySelectorAll('.beps .item').forEach(r => r.onclick = () => goEp(eps[r.dataset.i]));
      const g = $('#mgo'); if (g) g.onclick = () => { const s = +$('#msn').value || 1, e = +$('#men').value || 1; pick('series', `${x.id}:${s}:${e}`, x.name + ` S${s}:E${e}`, null, null, null, null, { season: s, episode: e, id: `${x.id}:${s}:${e}` }); };
    };
    draw();
  };
  curSeries = isSeries ? { x, all: sortedAll(), go: goEp, open: openBrowser } : { x, all: [], go: null, open: openBrowser };
  const paint = () => {
    if (isSeries) {
      draw(`<h3>Episodes</h3><div class="seasons">${seasons.map(s => `<span class="chip ${s===cur?'on':''}" data-s="${s}">Season ${s}</span>`).join('')}</div><div id="eps"></div><div id="strs"></div>`);
      const eps = epsOf(cur);
      $('#eps').innerHTML = eps.map(epRowHtml).join('');
      $('#eps').querySelectorAll('.item').forEach(e => e.onclick = () => { const v = eps[e.dataset.i]; goEp(v); });
      d.querySelectorAll('[data-s]').forEach(c => c.onclick = () => { cur = +c.dataset.s; paint(); });
    } else draw('<div id="strs"></div>');
    $('#dplay').onclick = () => { if (x.type === 'series' || x.type === 'anime' || isSeries) openBrowser(); else { const sa = streamArgs(); pick(sa[0], sa[1], x.name, x.url, x.headers, resume(), sa[2]); } };
  };
  wire = paint; paint();
  if (isSeries) { const all = x.videos.filter(v => v.season > 0 || seasons.every(s => s === 0)).sort((a, b) => a.season - b.season || (a.episode||0) - (b.episode||0)); let li = -1; all.forEach((v, i) => { if ((prog[v.id||v.url]||{}).done) li = i; });
    const nx = all.find(v => { const e = prog[v.id||v.url]; return e && !e.done && e.time > 10; }) || all.slice(li + 1)[0] || all[0]; const l = $('#dplayl'); if (l && nx) l.textContent = `${resEp(nx) ? 'Resume' : 'Play'} S${nx.season}:E${nx.episode || '?'}`; }
  // cast photos from TMDB when the user has a key (free); otherwise names only
  if (!x.castList || !x.castList.some(c => c.photo)) tmdbPeople(x).then(l => { if (l && l.length && !$('#detail').classList.contains('hidden')) { x.castList = l; const c = $('#dcast'); if (c) c.innerHTML = castRow(l); } });
}
function closeModal() { $('#detail').classList.add('hidden'); $('#trailer').classList.add('hidden'); document.body.classList.remove('indetail'); const v = $('#view'); if (route === 'home' || SUB.includes(route) === false) { /* refresh Continue Watching / watched badges */ if (['home','movie','series','lib'].includes(route) && !$('#search').value) { const y = v.scrollTop; render(); v.scrollTop = y; } } }

/* ---------- player (Netflix-style) ---------- */
let hls, hideT, curCtx = null, blobUrls = [], curSeries = null;
const V = () => $('#video'), fmt = t => { if (!isFinite(t)) return '0:00'; t = Math.floor(t); const h = Math.floor(t/3600), m = Math.floor(t%3600/60), s = t%60; return (h ? h + ':' + String(m).padStart(2,'0') : m) + ':' + String(s).padStart(2,'0'); };
const PLAY = '<svg viewBox="0 0 24 24" class="fill"><path d="M7 4.5v15l13-7.5z"/></svg>', PAUSE = '<svg viewBox="0 0 24 24" class="fill"><path d="M6 4.5h4v15H6zM14 4.5h4v15h-4z"/></svg>';
const VOLI = '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h4l5 4v-13l-5 4z" class="fill"/><path d="M16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11"/></svg>', MUTEI = '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h4l5 4v-13l-5 4z" class="fill"/><path d="m16 9.5 5 5M21 9.5l-5 5"/></svg>';
function srtToVtt(t) { t = t.replace(/\r/g, '').replace(/^\uFEFF/, ''); if (/^WEBVTT/.test(t)) return t; return 'WEBVTT\n\n' + t.replace(/(\d+:\d+:\d+),(\d+)/g, '$1.$2'); }
const closeMenus = () => document.querySelectorAll('.pmenu').forEach(m => m.classList.add('hidden')), menuOpen = () => !!document.querySelector('.pmenu:not(.hidden)');
const srcLabel = (s, i) => (s.label || s.from || ('Source ' + (i + 1)));
function drawQ(m) {
  m = m || $('#qmenu'); let h = '';
  if (hls && hls.levels && hls.levels.length > 1) {
    const lv = hls.levels.map((l, i) => ({ i, h: l.height || 0, b: l.bitrate || 0 })).sort((p, q) => q.h - p.h || q.b - p.b);
    h += `<div class="ccm-h">Quality</div><div class="ccm-i ${hls.autoLevelEnabled ? 'on' : ''}" data-l="-1">Auto${hls.autoLevelEnabled && hls.currentLevel >= 0 && hls.levels[hls.currentLevel] ? ` <small>${hls.levels[hls.currentLevel].height || ''}p now</small>` : ''}</div>` +
      lv.map(l => `<div class="ccm-i ${!hls.autoLevelEnabled && hls.currentLevel === l.i ? 'on' : ''}" data-l="${l.i}">${l.h ? l.h + 'p' : Math.round(l.b / 1000) + ' kbps'}</div>`).join('');
  }
  if (chain.length > 1) h += `<div class="ccm-h">Sources · same title</div>` + chain.map((s, i) => `<div class="ccm-i ${i === chainI ? 'on' : ''}" data-s="${i}">${esc(srcLabel(s, i))}${s.q ? ` <small>${esc(s.q)}</small>` : ''}</div>`).join('');
  if (!h) h = '<div class="ccm-h">Quality</div><div class="ccm-i">Only one source and no quality levels for this stream.</div>';
  m.innerHTML = h; m.dataset.q = '1';
  m.querySelectorAll('.ccm-i').forEach(e => e.onclick = ev => { ev.stopPropagation();
    if (e.dataset.l !== undefined) { hls.currentLevel = +e.dataset.l; toast(+e.dataset.l < 0 ? 'Quality: Auto' : 'Quality: ' + (hls.levels[+e.dataset.l].height || '') + 'p'); }
    else if (e.dataset.s !== undefined && +e.dataset.s !== chainI) { const at = T(); toast('Switching to ' + srcLabel(chain[+e.dataset.s], +e.dataset.s) + '…'); startSource(+e.dataset.s, at > 5 ? at : 0); }
    closeMenus(); showUI(); });
}
function seriesNav() {
  const cs = curSeries, ep = curCtx && curCtx.ep, ok = !!(cs && cs.x && curCtx && curCtx.type === 'series' && curCtx.itemId === cs.x.id);
  $('#peps').classList.toggle('hidden', !ok);
  let nx = null; if (ok && ep && cs.all.length) { const i = cs.all.findIndex(v => (v.id || v.url) === ep.id); nx = i >= 0 ? cs.all[i + 1] : null; }
  $('#pnext').classList.toggle('hidden', !nx); $('#pnext').title = nx ? `Next episode · S${nx.season}:E${nx.episode || '?'}` : ''; seriesNav.nx = nx;
}
function showUI() { $('#player').classList.remove('idle'); clearTimeout(hideT); if (!V().paused && !menuOpen()) hideT = setTimeout(() => $('#player').classList.add('idle'), 2800); }
function syncUI() { const v = V(); $('#player').classList.toggle('paused', v.paused); $('#pplay').innerHTML = $('#pplay2').innerHTML = v.paused ? PLAY : PAUSE; $('#pvol').innerHTML = v.muted || v.volume === 0 ? MUTEI : VOLI;
  const vr = $('#pvr'), vp = Math.round((v.muted ? 0 : v.volume) * 100); vr.style.background = `linear-gradient(90deg,#8b5cff,#ff4fa3 ${vp}%,rgba(255,255,255,.22) ${vp}%)`;
  const d = (D() && isFinite(D())) ? D() : 0, c = T() || 0, p = d ? c / d * 100 : 0; $('#pprog').style.width = p + '%'; $('#pknob').style.left = p + '%'; $('#ptime').textContent = d ? fmt(c) + ' / ' + fmt(d) : (curSrc && curSrc.live ? '● LIVE' : fmt(c));
  if (v.buffered.length && d) $('#pbuffered').style.width = ((tcOn ? tcOff : 0) + v.buffered.end(v.buffered.length - 1)) / d * 100 + '%'; }
const seek = dt => { if (curSrc && curSrc.live) return; setT(T() + dt); showUI(); flash(dt > 0 ? '+10s' : '-10s'); };
function flash(t) { toast(t); }
const toggle = () => { const v = V(); v.paused ? v.play().catch(() => {}) : v.pause(); showUI(); };
function fullscreen() { document.fullscreenElement ? document.exitFullscreen() : $('#player').requestFullscreen?.(); }
function addTrack(label, lang, vtt, on) {
  const url = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' })); blobUrls.push(url);
  const tr = document.createElement('track'); tr.kind = 'subtitles'; tr.label = label; tr.srclang = (lang || 'en').slice(0, 2); tr.src = url; V().appendChild(tr);
  tr.track.mode = on ? 'showing' : 'disabled'; if (on) [...V().textTracks].forEach(t => { if (t !== tr.track) t.mode = 'disabled'; }); drawCC();
}
let pendingSubs = [];
const langName = c => { try { return new Intl.DisplayNames(['en'], { type:'language' }).of(c) || c; } catch { return c; } };
function audioList() {
  const v = V(); try {
    if (hls && hls.audioTracks && hls.audioTracks.length > 1) return { items: hls.audioTracks.map((t, i) => ({ label: t.name || t.lang || 'Track ' + (i + 1), on: i === hls.audioTrack })), set: i => { hls.audioTrack = i; } };
    if (v.audioTracks && v.audioTracks.length > 1) return { items: [...v.audioTracks].map((t, i) => ({ label: t.label || t.language || 'Track ' + (i + 1), on: t.enabled })), set: i => { for (let k = 0; k < v.audioTracks.length; k++) v.audioTracks[k].enabled = k === i; } };
  } catch {} return null;
}
function renderTrackMenu(m, kind) {
  const tt = [...V().textTracks].filter(t => t.kind === 'subtitles' || t.kind === 'captions'), cur = tt.find(t => t.mode === 'showing');
  const au = audioList(); let h = '';
  if (kind !== 'subs') h += (au ? `<div class="ccm-h">Audio</div>` + au.items.map((t, i) => `<div class="ccm-i ${t.on ? 'on' : ''}" data-a="${i}">${esc(t.label)}</div>`).join('') : (kind === 'audio' ? '<div class="ccm-h">Audio</div><div class="ccm-i">This stream has one audio track.</div>' : ''));
  if (kind !== 'audio') h += `<div class="ccm-h">Subtitles</div><div class="ccm-i ${!cur ? 'on' : ''}" data-i="-1">Off</div>` + tt.map((t, i) => `<div class="ccm-i ${t === cur ? 'on' : ''}" data-i="${i}">${esc(t.label || t.language || 'Track ' + (i + 1))}</div>`).join('') +
    pendingSubs.filter(s => !s.loaded).map((s, i) => `<div class="ccm-i" data-p="${pendingSubs.indexOf(s)}">${esc(s.label)}</div>`).join('') +
    `<div class="ccm-i act" data-act="file">+ Load subtitle file…</div>` + (curCtx && curCtx.id ? `<div class="ccm-i act" data-act="find">↻ Search addon subtitles</div>` : '');
  m.innerHTML = h;
  m.querySelectorAll('.ccm-i').forEach(e => e.onclick = async ev => { ev.stopPropagation();
    if (e.dataset.a !== undefined) { au.set(+e.dataset.a); drawCC(); closeMenus(); return showUI(); }
    if (e.dataset.act === 'file') return $('#subfile').click();
    if (e.dataset.act === 'find') return loadAddonSubs(true);
    if (e.dataset.p !== undefined) { const s = pendingSubs[+e.dataset.p]; e.textContent = 'Loading…'; try { const t = await (await fetch(px(s.url))).text(); s.loaded = true; addTrack(s.label, s.lang, srtToVtt(t), true); } catch { toast('Could not load that subtitle'); } closeMenus(); return showUI(); }
    const i = +e.dataset.i; tt.forEach((t, k) => t.mode = k === i ? 'showing' : 'disabled'); drawCC(); closeMenus(); showUI(); });
}
function drawCC() {
  renderTrackMenu($('#ccmenu'), 'all');
  const sm = $('#submenu'); if (sm) renderTrackMenu(sm, 'subs');
  const am = $('#amenu'); if (am) renderTrackMenu(am, 'audio');
  const cur = [...V().textTracks].filter(t => t.kind === 'subtitles' || t.kind === 'captions').find(t => t.mode === 'showing');
  $('#pcc').classList.toggle('on', !!cur); const c2 = $('#pcc2'); if (c2) c2.classList.toggle('on', !!cur);
}
async function loadAddonSubs(manual) {
  if (!curCtx || !curCtx.id) return; const all = [];
  await Promise.all(providers.filter(p => p.on && p.kind === 'addon' && p.manifest && (p.manifest.resources || []).some(r => (r.name || r) === 'subtitles')).map(async p => {
    try { const j = await jget(`${base(p)}/subtitles/${curCtx.type}/${encodeURIComponent(curCtx.id)}.json`);
      const per = {}; for (const s of (j.subtitles || [])) { const l = s.lang || '??'; per[l] = (per[l] || 0) + 1; if (per[l] <= 3) all.push({ lang: l, url: s.url, label: `${langName(l)}${per[l] > 1 ? ' ' + per[l] : ''} · ${p.name}`, loaded: false }); } } catch {} }));
  all.sort((a, b) => (b.lang === 'eng') - (a.lang === 'eng') || a.lang.localeCompare(b.lang));
  pendingSubs = all.slice(0, 40); if (manual) toast(all.length ? all.length + ' subtitles found' : 'No subtitles from your addons');
  drawCC();
}
$('#subfile').onchange = async e => { const f = e.target.files[0]; if (!f) return; addTrack(f.name, 'en', srtToVtt(await f.text()), true); toast('Subtitles loaded'); e.target.value = ''; closeMenus(); };
const pkey = () => curCtx && curCtx.id ? curCtx.id : curUrl;
let curUrl = '', lastSave = 0;
function saveProg(force, done) {
  const v = V(), dd = D(); if (!curUrl || !isFinite(dd) || !dd || dd < 30 || (curSrc && curSrc.live)) return; const now = Date.now(); if (!force && now - lastSave < 5000) return; lastSave = now;
  const cc = T(), fin = done || cc / dd > 0.93 || dd - cc < 45;
  const e = { title: $('#ptitle').textContent, url: curUrl, ctx: curCtx, time: fin ? 0 : cc, duration: dd, done: fin };
  prog[pkey()] = { ...e, updated: now };
  fetch('/api/progress', { method: 'PUT', body: JSON.stringify({ key: pkey(), entry: e }) }).catch(() => {});
}
/* ----- playback engine: direct / proxy / hls.js / mpegts.js / ffmpeg compatibility mode, with automatic fallback to the next source ----- */
let mpg = null, caps = { ffmpeg:false }, chain = [], chainI = 0, att = [], attI = 0, tryGen = 0, runGen = 0, wd = null, reasons = [], tcOn = false, tcOff = 0, tcDur = 0, tcBuild = null, startAt = 0, curSrc = null, awd = null;
fetch('/api/caps').then(r => r.json()).then(c => caps = c).catch(() => {});
const T = () => { const v = V(); return tcOn ? tcOff + (v.currentTime || 0) : v.currentTime; };
const D = () => { const v = V(); return tcOn ? tcDur : v.duration; };
const hEnc = h => h && Object.keys(h).length ? btoa(unescape(encodeURIComponent(JSON.stringify(h)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : '';
const badHosts = LS.get('badHosts', {}), hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
const heavyFmt = s => /hevc|x\.?265|h\.?265|10[- ]?bit|dts|truehd|ac3/i.test(String((s.title || '') + ' ' + (s.name || '') + ' ' + (s.label || '')));
const heavyVideo = s => /hevc|x\.?265|h\.?265|10[- ]?bit/i.test(String((s.title || '') + ' ' + (s.name || '') + ' ' + (s.label || '')));
const markBad = u => { const h = hostOf(u); if (!h) return; badHosts[h] = Date.now(); LS.set('badHosts', badHosts); };
const hostBad = u => { const h = hostOf(u), t = h && badHosts[h]; if (!t) return false; if (Date.now() - t > 86400000) { delete badHosts[h]; LS.set('badHosts', badHosts); return false; } return true; };
const TKIND = { mkv:'mkv', mp4:'mp4', m4v:'mp4', webm:'mp4', avi:'avi', ts:'ts', m2ts:'ts', mov:'mp4' };
const torrentPrep = s => s.tp || (s.tp = fetch(s.url.replace('/stream?', '/info?')).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) return { torrentError: /no peers/.test(j.error || '') ? 'the torrent has no peers (dead or too slow)' : 'torrent error: ' + (j.error || r.status) }; s.tinfo = j; return { status: 200, kind: TKIND[j.ext] || 'unknown', ua: 'chrome' }; }).catch(() => ({ torrentError: 'torrent engine not reachable' })));
const sniffSrc = s => s.snP || (s.snP = fetch('/api/sniff?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '')).then(r => r.json()).catch(() => ({ status: 0, error: 'local server not reachable' })));
const sUrl = (s, k) => '/api/stream?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '') + (s.ua && s.ua !== 'chrome' ? '&ua=' + encodeURIComponent(s.ua) : '') + (k ? '&k=' + k : '');
const mediaWhy = e => !e ? 'unknown player error' : ({ 1:'playback was aborted', 2:'network error while loading (host unreachable or connection dropped)', 3:'the video could not be decoded (codec not supported by the built-in player)', 4:'format or codec not supported by the built-in player, or the link is not a playable file' }[e.code] || ('player error ' + e.code));
const sniffWhy = sn => sn.error ? (/timeout/.test(sn.error) ? 'the host did not answer in time' : /ENOTFOUND|EAI_AGAIN/.test(sn.error) ? 'host name not found (dead link or no internet)' : /ECONNREFUSED/.test(sn.error) ? 'connection refused by the host' : /CERT|SSL|TLS/i.test(sn.error) ? 'secure connection failed (' + sn.error + ')' : 'could not reach the host (' + sn.error + ')')
  : sn.status === 401 || sn.status === 403 ? `the host refused access (HTTP ${sn.status}). It may need a login, special headers, or a different network/VPN`
  : sn.status === 404 || sn.status === 410 ? `link not found (HTTP ${sn.status}), the source is gone or expired`
  : sn.status === 429 ? 'too many requests (HTTP 429), try again in a minute'
  : sn.status >= 500 ? `the host has an error (HTTP ${sn.status})`
  : sn.kind === 'html' ? 'the link opens a web page, not a video' : sn.kind === 'json' ? 'the link returns data, not a video' : sn.status >= 400 ? 'HTTP ' + sn.status : '';
const guessKind = (u, live) => /\.m3u8(\?|$)/i.test(u) ? 'hls' : /\.ts(\?|$)/i.test(u) ? 'ts' : /\.(mp4|m4v|webm)(\?|$)/i.test(u) ? 'mp4' : /\.mkv(\?|$)/i.test(u) ? 'mkv' : /\.(avi|flv)(\?|$)/i.test(u) ? 'avi' : live ? 'ts' : 'unknown';
const softErr = sn => sn.error && !/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|not an http/.test(sn.error); // a timeout or reset is "unknown", not a verdict
const ploadHide = () => { clearInterval(tpT); const p = $('#pload'); if (p) p.classList.add('hidden'); $('#player').classList.remove('loading'); };
const perrShow = t => { const e = $('#perr'); e.textContent = t; e.style.display = 'block'; $('#pbuf').classList.add('hidden'); ploadHide(); };
let tpT = 0;
const mb = n => (n / 1048576).toFixed(n > 10485760 ? 0 : 1);
function tpoll(s) {   // real torrent progress on the loading screen: peers, speed, how much of the file is in
  clearInterval(tpT); const e = $('#ptprog'); if (!e) return; e.textContent = ''; if (!s.torrent || !/\/api\/torrent\/stream/.test(s.url || '')) return;
  const u = s.url.replace('/stream?', '/status?'), t0 = Date.now(); let miss = 0;
  const tick = async () => { if (curSrc !== s || s.started || $('#pload').classList.contains('hidden')) { if (s.started) clearInterval(tpT); return; }
    try { const r = await fetch(u); if (!r.ok) throw 0; const j = await r.json();
      e.innerHTML = j.state === 'starting' ? `Finding peers… ${Math.round((Date.now() - t0) / 1000)}s` : j.cache != null ? `Streaming, not saving · ${j.peers} peers · ${mb(j.speed)} MB/s · ${mb(j.cache)} MB buffered<br><small>Only the part being watched is fetched and held in memory (max ${mb(j.cap)} MB). Nothing is written to your disks.</small>` : `${j.peers} peers · ${mb(j.speed)} MB/s · ${Math.round((j.progress || 0) * 100)}% of the file downloaded${j.size ? ' (' + mb(j.size) + ' MB)' : ''}`; }
    catch { if (++miss > 2) e.textContent = `Waiting for the torrent… ${Math.round((Date.now() - t0) / 1000)}s`; } };
  tick(); tpT = setInterval(tick, 1000);
}
const bufShow = on => { $('#pbuf').classList.toggle('hidden', !on); $('#player').classList.toggle('buffering', !!on); };
function engineOff() { clearTimeout(wd); clearTimeout(awd); try { hls?.destroy(); } catch {} hls = null; try { mpg?.destroy(); } catch {} mpg = null; const v = V(); v.onerror = null; v.onloadedmetadata = null; v.onloadeddata = null; v.onplaying = null; }
function tcUrl(s, ss, vc) { return '/api/transcode?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '') + (s.ua && s.ua !== 'chrome' ? '&ua=' + encodeURIComponent(s.ua) : '') + '&ss=' + Math.floor(ss) + (vc ? '&vc=copy' : '') + (s.live ? '&live=1' : ''); }
function planFor(s) {
  const A = [], px = s.ua === 'vlc' || (s.headers && Object.keys(s.headers).length), k = s.kind;
  const add = (m, src, label) => A.push({ m, src, label });
  if (k === 'hls') { if (!px) add('hls', s.url, 'HLS direct'); add('hls', sUrl(s, 'hls'), 'HLS via proxy'); }
  else if (k === 'ts') { if (!px) add('ts', s.url, 'MPEG-TS direct'); add('ts', sUrl(s), 'MPEG-TS via proxy'); if (s.live) add('hls', sUrl(s, 'hls'), 'HLS via proxy'); }
  else if (k === 'mkv' || k === 'avi' || k === 'flv') { if (k === 'mkv' && !s.notWebReady && !heavyFmt(s)) { if (!px) add('direct', s.url, 'direct'); add('direct', sUrl(s), 'via proxy'); } }
  else { if (!s.notWebReady && !heavyVideo(s)) { if (!px) add('direct', s.url, 'direct'); add('direct', sUrl(s), 'via proxy'); } }   // sources that need special headers or a VLC identity play straight through the local proxy (it adds them) instead of waiting for a full video conversion; a bad codec still falls back to compatibility mode on its own
  add('tc', '', 'compatibility mode');
  return A;
}
async function startSource(i, at) {
  const g = ++runGen; chainI = i; const s = curSrc = chain[i]; reasons = []; engineOff(); tryGen++; startAt = at || 0; tcOn = false; s.started = false;
  if (i > 0 && s.url && hostBad(s.url) && chain.slice(i + 1).some(x => x.url && !hostBad(x.url))) { (nextSource.log = nextSource.log || []).push(`Source ${i + 1}${s.from ? ' (' + s.from + ')' : ''}: skipped, this host refused access recently`); toast(`Source ${i + 1} is blocked, trying the next one…`); return startSource(i + 1, at); }
  s.live = !!(curCtx && curCtx.type === 'tv'); $('#player').classList.toggle('live', s.live);
  const v = V(); v.removeAttribute('src'); v.load(); bufShow(true); $('#perr').style.display = 'none';
  const n = chain.length > 1 ? ` (source ${i + 1} of ${chain.length})` : '';
  $('#pstat').textContent = (s.live ? 'Connecting' : 'Checking the stream') + n + '…'; $('#pstat').classList.remove('hidden');
  const snP = s.torrent ? torrentPrep(s) : sniffSrc(s); tpoll(s);
  chain.slice(i + 1, i + 3).forEach(x => { if (x.url && !x.live && !x.torrent && !hostBad(x.url)) sniffSrc(x); }); // pre-check the next sources so failover does not wait on their check
  if (s.live) { // live TV: start playing on a best guess right away, let the check run in parallel and correct course if needed
    s.kind = guessKind(s.url, true); s.ua = 'chrome'; att = planFor(s); attI = 0; runAttempt();
    snP.then(sn => {
      if (g !== runGen || s.started) return;
      if (sn.error === 'timeout') s.hostSlow = true;
      const why = softErr(sn) ? '' : sniffWhy(sn);
      if (why) { reasons.push(why); if (sn.status === 401 || sn.status === 403) markBad(s.url); tryGen++; engineOff(); return nextSource(); }
      if (sn.error) return;
      const kinds = ['hls', 'ts', 'mp4', 'mkv'], changed = (sn.kind && kinds.includes(sn.kind) && sn.kind !== s.kind) || (sn.ua === 'vlc' && s.ua !== 'vlc');
      if (changed) { if (kinds.includes(sn.kind)) s.kind = sn.kind; s.ua = sn.ua || 'chrome'; att = planFor(s); attI = 0; runAttempt(); }
    });
    return;
  }
  let sn = await snP; if (g !== runGen) return;
  if (sn.torrentError) { reasons.push(sn.torrentError); return nextSource(); }
  if (sn.error === 'timeout') s.hostSlow = true;
  if (softErr(sn)) sn = { status: 200, kind: guessKind(s.url, false), ua: 'chrome', guessed: true };
  s.kind = sn.kind || 'unknown'; s.ua = sn.ua || 'chrome';
  const why = sniffWhy(sn);
  if (why) { reasons.push(why); if (sn.status === 401 || sn.status === 403) markBad(s.url); return nextSource(); }
  att = planFor(s); attI = 0;
  if (att[0] && att[0].m === 'tc' && !s.live && !s.probe && !s.probeP) { s.probeP = fetch('/api/probe?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '') + (s.ua && s.ua !== 'chrome' ? '&ua=' + encodeURIComponent(s.ua) : '')).then(r => r.json()).catch(() => ({})).then(p => (s.probe = p)); }   // conversion is the first plan: start reading the codec info now, not after the screen says Loading
  runAttempt();
}
function nextSource() {
  const last = reasons[reasons.length - 1] || 'unknown problem', failed = { ...curSrc, why: last }; (nextSource.log = nextSource.log || []).push(`Source ${chainI + 1}${curSrc.from ? ' (' + curSrc.from + ')' : ''}: ${reasons.join('; ')}`); nextSource.n = (nextSource.n || 0) + 1;
  if (nextSource.n >= 6 && chainI + 1 < chain.length) { clearInterval(tpT); $('#pstat').classList.add('hidden'); return perrShow(`The first ${nextSource.n} sources did not work, so I stopped here to keep your PC free.\n` + nextSource.log.slice(-3).join('\n') + '\nClose the player and pick another source from the list (more seeders is better).'); }
  if (chainI + 1 < chain.length) { const tag = /refused access/.test(last) ? 'is blocked' : /not supported by the built-in player|could not be decoded/.test(last) ? 'is not compatible' : 'did not work'; toast(`Source ${chainI + 1} ${tag}, trying the next one…`); return startSource(chainI + 1, startAt); }
  $('#pstat').classList.add('hidden');
  perrShow('Could not play this title.\n' + nextSource.log.slice(-5).join('\n') + (caps.ffmpeg ? '' : '\n(Compatibility mode is not available in this build.)') + '\nTry another source from the list, or check the link.');
}
function nextAttempt() {
  if (curSrc && curSrc.hostSlow && !curSrc.started) return nextSource(); // the host does not answer at all: other engines would hit the same wall
  if (attI + 1 < att.length) { attI++; return runAttempt(); }
  nextSource();
}
async function runAttempt() {
  const a = att[attI], v = V(), s = curSrc, my = ++tryGen, at = tcOn ? T() : (startAt || 0);
  engineOff(); const fail = why => { if (my !== tryGen) return; reasons.push(a.label + ': ' + why); const tcI = att.findIndex((x, j) => j > attI && x.m === 'tc'); if (/not supported by the built-in player|could not be decoded/.test(why) && tcI > 0) { attI = tcI; return runAttempt(); } nextAttempt(); };
  const label = (chain.length > 1 ? `Source ${chainI + 1}/${chain.length} · ` : '') + a.label; $('#pstat').textContent = 'Loading · ' + label + (a.m === 'tc' ? ' (converting the video, this can take a minute)' : ''); $('#pstat').classList.remove('hidden'); bufShow(true);
  tcOn = false; tcOff = 0; tcDur = 0; v.removeAttribute('src');
  if (a.m === 'tc') {
    if (!caps.ffmpeg) return fail('not available in this build');
    const pr = s.live ? {} : (s.probe || (s.probeP ? await s.probeP : (s.probe = await fetch('/api/probe?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '') + (s.ua && s.ua !== 'chrome' ? '&ua=' + encodeURIComponent(s.ua) : '')).then(r => r.json()).catch(() => ({})))));
    if (my !== tryGen) return; s.codecs = pr.v ? `video ${pr.v}${pr.v10 ? ' 10-bit' : ''}${pr.a ? ', audio ' + pr.a : ''}` : '';
    if (pr.error && !pr.v && !s.live) return fail(pr.error.replace(/^\d+ /, 'host says ') + ' (no readable video)');
    const copy = !s.live && pr.v === 'h264' && !pr.v10; tcOn = true; tcOff = at > 10 ? at : 0; tcDur = pr.duration || 0; tcBuild = ss => tcUrl(s, ss, copy);
    v.onerror = () => fail(mediaWhy(v.error) + (s.codecs ? ` [${s.codecs}]` : ''));
    v.onloadeddata = () => { s.started = true; clearTimeout(wd); bufShow(false); $('#pstat').classList.add('hidden'); ploadHide(); };
    wd = setTimeout(() => fail('no data after ' + (s.torrent ? 90 : 45) + ' s' + (s.codecs ? ` [${s.codecs}]` : '')), s.torrent ? 90000 : 45000);
    v.src = tcBuild(tcOff); v.play().catch(() => {}); syncUI(); return;
  }
  v.onerror = () => fail(mediaWhy(v.error));
  v.onloadedmetadata = () => { if (at > 10 && isFinite(v.duration) && v.duration > 60 && at < v.duration - 30 && !s.live) { v.currentTime = at; toast('Resumed at ' + fmt(at)); } };
  v.onloadeddata = () => { s.started = true; clearTimeout(wd); bufShow(false); $('#pstat').classList.add('hidden'); ploadHide(); };
  v.onplaying = () => { if (my !== tryGen) return; v.onplaying = null; clearTimeout(awd); awd = setTimeout(() => audioCheck(my), 3500); };
  const wdMs = s.live ? 12000 : s.torrent ? 70000 : 25000; wd = setTimeout(() => fail('no data after ' + wdMs / 1000 + ' s' + (s.hostSlow ? ' (the host does not answer)' : '') + (s.torrent ? ' (the torrent is too slow, few peers)' : '')), wdMs);
  if (a.m === 'hls') {
    if (!window.Hls || !Hls.isSupported()) return fail('HLS not supported here');
    let net = 0, med = 0; hls = new Hls({ maxBufferLength: 40, manifestLoadingMaxRetry: 0, levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 3 }); hls.loadSource(a.src); hls.attachMedia(v);
    hls.on(Hls.Events.ERROR, (_, d) => { if (!d.fatal) return; if (d.response && (d.response.code === 401 || d.response.code === 403)) markBad(s.url); if (d.type === Hls.ErrorTypes.NETWORK_ERROR && d.details !== 'manifestLoadError' && net++ < 2) hls.startLoad(); else if (d.type === Hls.ErrorTypes.MEDIA_ERROR && med++ < 1) hls.recoverMediaError(); else fail('HLS ' + (d.details || d.type) + (d.response && d.response.code ? ' (HTTP ' + d.response.code + ')' : '')); });
  } else if (a.m === 'ts') {
    if (!window.mpegts || !mpegts.isSupported()) return fail('MPEG-TS not supported here');
    mpg = mpegts.createPlayer({ type: 'mpegts', isLive: !!s.live, url: a.src }, { enableWorker: false, liveBufferLatencyChasing: true, lazyLoadMaxDuration: 60 });
    mpg.attachMediaElement(v); mpg.on(mpegts.Events.ERROR, (t, d) => fail('MPEG-TS ' + (d || t))); mpg.load();
  } else v.src = a.src;
  v.play().catch(() => {}); syncUI();
}
async function audioCheck(my) { // video plays but no sound / no picture: usually AC3, E-AC3, DTS or HEVC. Switch to compatibility mode.
  const v = V(); if (my !== tryGen || tcOn || v.paused || !caps.ffmpeg || !curSrc) return;
  const noPic = v.videoWidth === 0 && v.readyState >= 2, noSnd = typeof v.webkitAudioDecodedByteCount === 'number' && v.webkitAudioDecodedByteCount === 0 && v.currentTime > 1.5 && !v.muted;
  if (!noPic && !noSnd) return;
  const s = curSrc, pr = s.live ? { a: '?' } : s.probe || (s.probe = await fetch('/api/probe?url=' + encodeURIComponent(s.url) + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '')).then(r => r.json()).catch(() => ({})));
  if (my !== tryGen || (!noPic && !pr.a)) return; // no audio track at all: nothing to fix
  reasons.push(`direct: ${noPic ? 'no picture' : 'no sound'} (${pr.v || '?'} / ${pr.a || '?'} not supported)`); startAt = T(); toast('Audio/video format not supported, switching to compatibility mode…');
  att = [{ m: 'tc', label: 'compatibility mode' }]; attI = 0; tcOn = false; runAttempt();
}
function setT(t) {
  const v = V(); t = Math.max(0, D() ? Math.min(D() - 1, t) : t);
  if (tcOn && tcBuild) { tcOff = t; v.src = tcBuild(t); v.play().catch(() => {}); bufShow(true); } else v.currentTime = t;
}
function play(url, title, ctx, opts) {
  opts = opts || {}; const v = V(); closePicker();
  chain = [{ torrent: !!opts.torrent, url, headers: opts.headers, notWebReady: opts.notWebReady, from: opts.from, label: opts.label, q: opts.q, live: !!(ctx && ctx.type === 'tv') }, ...(opts.alts || [])]; nextSource.log = []; nextSource.n = 0; $('#pdl').onclick = () => startDownload(curSrc || chain[0], $('#ptitle').textContent); $('#pdl').classList.toggle('hidden', !!(ctx && ctx.type === 'tv')); $('#pcancel').onclick = () => closePlayer();
  curCtx = ctx || null; curUrl = url; lastSave = 0;
  const saved = prog[pkey()]; const at = saved && !saved.done && saved.time > 10 ? saved.time : 0;
  $('#player').classList.remove('hidden'); $('#player').classList.add('loading'); $('#ptitle').textContent = title; $('#perr').style.display = 'none';
  const pbg = ctx && (ctx.background || ctx.poster); $('#pload .plbg').style.backgroundImage = pbg ? `url("${String(pbg).replace(/["\\]/g, '')}")` : 'none';
  const plg = ctx && ctx.logo, li = $('#pllogo'), lt = $('#pltitle');
  lt.textContent = title;
  if (plg) { li.src = plg; li.classList.remove('hidden'); lt.classList.add('hidden'); li.onerror = () => { li.classList.add('hidden'); lt.classList.remove('hidden'); }; }
  else { li.classList.add('hidden'); lt.classList.remove('hidden'); }
  $('#plfrom').textContent = opts.from || '';
  $('#pldesc').textContent = String((ctx && ctx.description) || '').slice(0, 300);
  $('#pload').classList.remove('hidden');
  const pmeta = []; if (opts.from) pmeta.push(`<i class="bd"></i><b>${esc(opts.from)}</b>`); if (opts.q) pmeta.push(`<i class="qd"></i>${esc(opts.q)}`); if (opts.label) pmeta.push(`<span>${esc(opts.label)}</span>`);
  $('#psub').innerHTML = pmeta.join('<span class="sep">\u2022</span>');
  v.querySelectorAll('track').forEach(t => t.remove()); blobUrls.forEach(URL.revokeObjectURL); blobUrls = []; pendingSubs = []; closeMenus(); seriesNav();
  drawCC(); syncUI(); showUI(); startSource(0, at); setTimeout(() => loadAddonSubs(false), 600);
}
function closePlayer() { clearInterval(tpT); if (chain.some(x => x.torrent)) fetch('/api/torrent/stop').catch(() => {}); const v = V(); saveProg(true); runGen++; tryGen++; engineOff(); v.pause(); v.removeAttribute('src'); v.load(); v.querySelectorAll('track').forEach(t => t.remove()); tcOn = false; if (document.fullscreenElement) document.exitFullscreen(); ploadHide(); $('#pstat').classList.add('hidden'); $('#player').classList.remove('live', 'buffering'); $('#player').classList.add('hidden'); }

/* ---------- source picker ---------- */
let pickGen = 0;
const Q_RE = /(2160p|4k|uhd|1080p|720p|480p|360p)/i;
const qualOf = s => { const m = (String(s.name || '') + ' ' + String(s.title || '')).match(Q_RE); if (!m) return ''; const q = m[1].toLowerCase(); return q === '4k' || q === 'uhd' || q === '2160p' ? '4K' : q.replace('p', 'p'); };
const fmtSize = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB';
const seedsOf = s => { const m = String(s.title || '').match(/👤\s*(\d+)/); return m ? +m[1] : -1; };
const sizeOf = s => { if (s.size) return fmtSize(s.size); const m = String(s.title || '').match(/(\d+(?:[.,]\d+)?)\s?(GB|MB|GiB|MiB)/i); return m ? m[1] + ' ' + m[2].toUpperCase().replace('IB', 'B') : ''; };
const TAGS = [[/hdr10\+?|\bhdr\b/i, 'HDR'], [/dolby.?vision|\bdv\b/i, 'DV'], [/hevc|x265|h\.?265/i, 'HEVC'], [/10.?bit/i, '10-bit'], [/atmos/i, 'Atmos'], [/remux/i, 'REMUX'], [/blu.?ray|bdrip/i, 'BluRay'], [/web.?dl|webrip/i, 'WEB'], [/e?ac3|dd\+|dts/i, 'AC3/DTS']];
const tagsOf = s => { const t = String(s.name || '') + ' ' + String(s.title || ''); return TAGS.filter(([r]) => r.test(t)).map(x => x[1]); };
function closePicker() { pickGen++; const p = $('#picker'); if (p) p.classList.add('hidden'); }
/* ---------- downloads (explicit, kept on disk) ---------- */
let dlT = 0;
async function startDownload(s, title) {
  if (!s || !s.url || s.live) return toast('This source cannot be downloaded');
  try { const r = await fetch('/api/dl/start?url=' + encodeURIComponent(s.url) + '&title=' + encodeURIComponent(title || 'video') + (hEnc(s.headers) ? '&h=' + hEnc(s.headers) : '') + (s.ua && s.ua !== 'chrome' ? '&ua=' + encodeURIComponent(s.ua) : ''), { method: 'GET' }); const j = await r.json(); if (!r.ok) return toast(j.error || 'Could not start the download');
    toast('Download started. Find it under Downloads in the left bar.'); } catch { toast('Could not start the download'); }
}
const fmtB = n => n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(0) + ' MB' : Math.round(n / 1024) + ' KB';
async function renderDownloads() {
  const v = $('#view'); clearInterval(dlT);
  v.innerHTML = `<h2>Downloads <small>saved on this PC, kept until you delete them</small></h2><div class="panel dlbar"><div><b>Folder</b><div class="dlpath" id="dldir">…</div></div><div class="dlbtns"><button class="pill" id="dlopen">Open folder</button><button class="pill" id="dlchg">Change folder</button></div></div><div id="dlchgbox" class="panel hidden"><div id="dldrives" style="margin-bottom:8px"></div><input id="dlnew" style="width:100%;box-sizing:border-box" placeholder="Full path, e.g. D:\\Movies"><div style="margin-top:8px"><button class="pill" id="dlsave">Save folder</button> <small id="dlerr" style="color:#ffb4c8"></small></div></div><div id="dllist"></div><div class="dlnote">Streaming does not save anything: it only holds the part you are watching in memory, nothing is written to disk. Only items you press Download on are kept here.</div>`;
  const act = async (a, id) => { await fetch('/api/dl/' + a + '?id=' + id).catch(() => {}); paint(); };
  const paint = async () => {
    if (route !== 'downloads') return clearInterval(dlT);
    let j; try { j = await (await fetch('/api/dl/list')).json(); } catch { return; } if (!$('#dllist')) return;
    $('#dldir').textContent = j.dir;
    const dlItems = j.items.slice().reverse().map(d => { const pct = d.size ? Math.min(100, d.got / d.size * 100) : 0, sizeTxt = d.unit === 'pct' ? ` · ${Math.round(pct)}% · ${fmtB(d.bytes)} saved` : d.size ? ` · ${fmtB(d.got)} of ${fmtB(d.size)}` : '', st = { starting: 'Starting…', downloading: 'Downloading', paused: 'Paused', done: 'Finished', error: 'Failed' }[d.state] || d.state;
      return `<div class="panel dli" data-k="${d.id}${d.state}"><div class="dlt"><b>${esc(d.title)}</b><small>${st}${d.state === 'downloading' ? ` · ${fmtB(d.speed)}/s${d.kind === 'torrent' ? ' · ' + d.peers + ' peers' : ''}` : ''}${sizeTxt}${d.err ? ' · ' + esc(d.err) : ''}</small><div class="dlprog"><i style="width:${d.state === 'done' ? 100 : pct}%"></i></div></div><div class="dlbtns">${d.state === 'downloading' || d.state === 'starting' ? `<button class="pill" data-a="pause" data-id="${d.id}">Pause</button>` : ''}${d.state === 'paused' || d.state === 'error' ? `<button class="pill" data-a="resume" data-id="${d.id}">${d.state === 'error' ? 'Retry' : 'Resume'}</button>` : ''}${d.state === 'done' ? `<button class="pill" data-a="open" data-id="${d.id}">Show file</button><button class="pill" data-a="remove" data-id="${d.id}">Clear</button>` : `<button class="pill" data-a="cancel" data-id="${d.id}">Cancel</button>`}</div></div>`; });
    { const L = $('#dllist'); if (!dlItems.length) { if (!L.querySelector('.empty')) L.innerHTML = '<div class="empty">No downloads yet. Press the download button on a source or in the player.</div>'; }
      else { if (L.querySelector('.empty')) L.innerHTML = '';   // update in place: only rows whose buttons changed are replaced, so nothing flashes
        dlItems.forEach((h, i) => { const t = document.createElement('div'); t.innerHTML = h; const nw = t.firstElementChild, old = L.children[i];
          if (old && old.dataset.k === nw.dataset.k) { const o1 = old.querySelector('small'), n1 = nw.querySelector('small'); if (o1.innerHTML !== n1.innerHTML) o1.innerHTML = n1.innerHTML; const o2 = old.querySelector('.dlprog i'), n2 = nw.querySelector('.dlprog i'); if (o2.style.width !== n2.style.width) o2.style.width = n2.style.width; }
          else if (old) L.replaceChild(nw, old); else L.appendChild(nw); });
        while (L.children.length > dlItems.length) L.removeChild(L.lastChild); } }
    document.querySelectorAll('#dllist [data-a]').forEach(b => b.onclick = () => act(b.dataset.a, b.dataset.id));
  };
  $('#dlopen').onclick = () => fetch('/api/dl/open?id=none').catch(() => {});
  $('#dlchg').onclick = async () => { $('#dlchgbox').classList.toggle('hidden'); try { const j = await (await fetch('/api/dl/drives')).json(); $('#dldrives').innerHTML = j.drives.map(d => `<button class="pill" data-p="${esc(d.path)}" style="margin:0 6px 6px 0">${esc(d.root)} ${fmtB(d.free)} free${d.system ? ' (system drive)' : ''}</button>`).join(''); document.querySelectorAll('#dldrives [data-p]').forEach(b => b.onclick = () => { $('#dlnew').value = b.dataset.p; $('#dlsave').click(); }); } catch {} };
  $('#dlsave').onclick = async () => { const r = await fetch('/api/dl/dir?set=' + encodeURIComponent($('#dlnew').value.trim())), j = await r.json(); if (!r.ok) $('#dlerr').textContent = j.error; else { $('#dlerr').textContent = ''; $('#dlchgbox').classList.add('hidden'); toast('Download folder saved'); paint(); } };
  await paint(); dlT = setInterval(paint, 1500);
}
const sScore = s => { const q = qualOf(s), r = { '4K': 5, '2160p': 5, '1080p': 4, '720p': 3, '480p': 2, '360p': 1 }[q] || 0; return (s.url ? 10 : 0) + r - (s.notWebReady ? 2 : 0) - Math.min(2, (s.ms || 0) / 4000) - (s.url && hostBad(s.url) ? 6 : 0) - (heavyFmt(s) ? 2 : 0) + (s.torrent && s.infoHash ? (seedsOf(s) === 0 ? -5 : Math.min(3, Math.log10(1 + seedsOf(s))) - 1) : 0); };
async function openPicker(o) {
  const p = $('#picker'), g = ++pickGen; p.classList.remove('hidden');
  const job = streamJob(o.type, o.id, o.title, o.altIds), re = o.resume;
  const alt = s => ({ torrent:!!(s.torrent && s.infoHash), url:s.url, headers:s.headers, notWebReady:s.notWebReady, from:s.from, label:String(s.title || s.name || 'Stream').split('\n')[0].trim().slice(0, 60), q:qualOf(s) || '' });
  const shellHtml = (body, chips) => `<div class="pbox"><div class="phead"><div><h3>Choose a source</h3><small>${esc(o.title)}</small></div><button class="rb" id="pkx" title="Close (Esc)">✕</button></div>${chips || ''}<div class="pbody">${body}</div></div>`;
  let filt = 'All', ddOpen = false, ddQ = '', chipX = 0, shown = 60;
  let timer = 0, painted = false, moreLeft = 0;
  const paint = () => { timer = 0; if (g !== pickGen) { job.subs.delete(later); return; }
    if (ddOpen && p.querySelector('.pcq') && document.activeElement === p.querySelector('.pcq') && !paint.force) { timer = setTimeout(paint, 500); return; } paint.force = false;
    const ss = job.out.map((s, i) => (s.i = i, s)), P = ss.filter(s => s.url).sort((a, b) => sScore(b) - sScore(a));
    const groups = []; [...ss].sort((a, b) => sScore(b) - sScore(a)).forEach(s => { let gp = groups.find(x => x.name === s.from); if (!gp) groups.push(gp = { name:s.from, rows:[] }); gp.rows.push(s); });
    let html = re ? `<div class="srow resume" data-resume><span class="sq">▶</span><div class="sm"><b>Resume from ${fmt(re.time)}</b><small>Continue with the source you used last</small></div></div>` : '';
    if (P.length) { const b = P[0], lb = alt(b); html += `<div class="srow resume" data-best><span class="sq">★</span><div class="sm"><b>Play best source</b><small>${esc(b.from)}${lb.q ? ' · ' + esc(lb.q) : ''} · ${esc(lb.label)}</small></div></div>`; }
    if (filt !== 'All' && !groups.some(x => x.name === filt)) filt = 'All';
    const chipsInner = groups.length > 1 ? `<div class="pchips" role="tablist"><button class="pchip ${filt === 'All' ? 'on' : ''}" data-f="All">All <small>${ss.length}</small></button>${groups.map(gp => `<button class="pchip ${filt === gp.name ? 'on' : ''}" data-f="${esc(gp.name)}">${esc(gp.name)} <small>${gp.rows.length}</small></button>`).join('')}</div>` : '';
    const many = groups.length > 5;
    const chips = groups.length > 1 ? `<div class="pcbar"><button class="pcarr l" tabindex="-1" aria-label="Scroll left">‹</button>${chipsInner}<button class="pcarr r" tabindex="-1" aria-label="Scroll right">›</button>${many ? `<button class="pcmore ${ddOpen ? 'on' : ''}" title="Search all providers">All providers ▾</button>` : ''}</div>${ddOpen ? `<div class="pcdd"><input class="pcq" placeholder="Search ${groups.length} providers…" value="${esc(ddQ)}"><div class="pcl">${[{ name:'All', n:ss.length }, ...groups.map(gp => ({ name:gp.name, n:gp.rows.length }))].filter(x => !ddQ || x.name.toLowerCase().includes(ddQ.toLowerCase())).map(x => `<button class="pcli ${filt === x.name ? 'on' : ''}" data-f="${esc(x.name)}"><span>${esc(x.name)}</span><small>${x.n}</small></button>`).join('') || '<div class="pnote">No match</div>'}</div></div>` : ''}` : '';
    const allRows = groups.filter(gp => filt === 'All' || gp.name === filt).flatMap(gp => gp.rows).sort((a, b) => sScore(b) - sScore(a)); moreLeft = allRows.length - shown;   // lazy: only the first rows are drawn, more are added while scrolling
    html += [{ name:'', rows:allRows.slice(0, shown) }].map(gp => gp.rows.map(s => {
      const lines = String(s.title || 'Stream').split('\n').map(x => x.trim()).filter(Boolean), q = qualOf(s), sz = sizeOf(s);
      return `<div class="srow ${s.url ? '' : 'off'}" data-i="${s.i}"><span class="sq ${q ? 'q' + q.replace(/\W/g, '') : ''}">${esc(q || '·')}</span><div class="sm"><b>${esc(lines[0] || 'Stream')}</b>${lines[1] ? `<small>${esc(lines.slice(1).join(' · '))}</small>` : ''}${groups.length > 1 && filt === 'All' ? `<small class="sfrom">${esc(s.from)}</small>` : ''}</div><div class="stg">${s.url && !s.live ? `<button class="dlb" data-dl="${s.i}" title="Download this source to your PC">Download</button>` : ''}${tagsOf(s).map(t => `<i>${esc(t)}</i>`).join('')}${sz ? `<i class="sz">${esc(sz)}</i>` : ''}${s.torrent && s.infoHash && seedsOf(s) >= 0 ? `<i class="sd">${seedsOf(s)} seeders</i>` : ''}${s.url ? '' : s.torrent ? '<i class="sz">Torrent, needs 0.7.0</i>' : `<i class="sz" title="fields: ${esc(s.keys || '')}">No playable link</i>`}${s.url && hostBad(s.url) ? '<i class="sz">blocked recently</i>' : ''}${heavyFmt(s) ? '<i class="sz">may need conversion</i>' : ''}</div></div>`; }).join('')).join('');
    if (moreLeft > 0) html += `<div class="pnote" id="pmore">${allRows.length} sources · the rest load as you scroll</div>`;
    if (!job.done) html += `<div class="pnote"><div class="spin" style="width:18px;height:18px;display:inline-block;vertical-align:middle;margin-right:8px"></div>Still asking more addons… ${ss.length ? ss.length + ' found so far' : ''}</div>`;
    else if (!ss.length) html += '<div class="pnote">No sources found.' + (job.errs.length ? '<br><small>' + [...new Set(job.errs.map(e => e.from + ': ' + e.msg))].slice(0, 6).map(esc).join('<br>') + '</small>' : ' Add a stream addon (Providers) or an M3U list.') + '</div>';
    else if (job.total) html += `<div class="pnote">${ss.length} sources · all addons answered in ${(job.total / 1000).toFixed(1)}s</div>`;
    const keep = p.querySelector('.pbody'), st = keep ? keep.scrollTop : 0;
    const hadFocus = p.contains(document.activeElement) && document.activeElement.classList.contains('pchip') ? document.activeElement.dataset.f : null, cx0 = p.querySelector('.pchips') ? p.querySelector('.pchips').scrollLeft : chipX;
    p.innerHTML = shellHtml(html, chips); $('#pkx').onclick = closePicker; wireChips(cx0, hadFocus); p.onclick = e => { if (e.target === p) closePicker(); }; if (st) p.querySelector('.pbody').scrollTop = st; painted = true;
    const run = s => { if (!s.url) return toast(s.torrent ? 'Torrent streams need Prime OSS 0.7.0' : 'This stream has no playable link'); const k = P.indexOf(s);
      play(s.url, o.title, o.ctx, { torrent:!!(s.torrent && s.infoHash), headers:s.headers, notWebReady:s.notWebReady, from:s.from, label:alt(s).label, q:alt(s).q, alts:[...P.slice(k + 1), ...P.slice(0, k)].map(alt) }); };
    p.querySelectorAll('.srow[data-i]').forEach(r => r.onclick = () => run(ss[+r.dataset.i]));
    p.querySelectorAll('[data-dl]').forEach(b => b.onclick = e => { e.stopPropagation(); startDownload(ss[+b.dataset.dl], o.title); });
    const bb = p.querySelector('[data-best]'); if (bb) bb.onclick = () => run(P[0]);
    const pb = p.querySelector('.pbody'); if (pb) pb.onscroll = () => { if (moreLeft > 0 && pb.scrollTop + pb.clientHeight > pb.scrollHeight - 400) { shown += 80; paint.force = true; paint(); } };
    const rr = p.querySelector('[data-resume]'); if (rr) rr.onclick = () => play(re.url, re.title, re.ctx, { alts:P.map(alt) });
    if (job.done) job.subs.delete(later);
  };
  const pick = f => { filt = f; shown = 60; ddOpen = false; ddQ = ''; paint.force = true; paint(); const a = p.querySelector('.pchip.on'); if (a) a.scrollIntoView({ inline:'center', block:'nearest' }); };
  const wireChips = (cx0, focusF) => {
    p.querySelectorAll('.pchip,.pcli').forEach(b => b.onclick = () => pick(b.dataset.f));
    const sc = p.querySelector('.pchips'); if (!sc) return; const bar = sc.parentNode, L = bar.querySelector('.l'), R = bar.querySelector('.r');
    const edges = () => { chipX = sc.scrollLeft; const m = sc.scrollWidth - sc.clientWidth - 1; bar.classList.toggle('fl', sc.scrollLeft > 1); bar.classList.toggle('fr', sc.scrollLeft < m); L.style.display = sc.scrollLeft > 1 ? '' : 'none'; R.style.display = sc.scrollLeft < m ? '' : 'none'; };
    sc.scrollLeft = cx0; sc.onscroll = edges; edges(); requestAnimationFrame(edges);
    const step = d => sc.scrollBy({ left:d * Math.max(160, sc.clientWidth * .7), behavior:'smooth' });
    L.onclick = () => step(-1); R.onclick = () => step(1);
    bar.addEventListener('wheel', e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); sc.scrollLeft += e.deltaY; } }, { passive:false });   // plain mouse wheel scrolls sideways
    let dn = null, moved = false;   // drag with the mouse to scroll
    sc.onmousedown = e => { if (e.button === 0) { dn = { x:e.clientX, l:sc.scrollLeft }; moved = false; } };
    window.addEventListener('mousemove', sc._mm = e => { if (!dn) return; const dx = e.clientX - dn.x; if (Math.abs(dx) > 4) moved = true; if (moved) sc.scrollLeft = dn.l - dx; });
    window.addEventListener('mouseup', sc._mu = () => { dn = null; window.removeEventListener('mousemove', sc._mm); window.removeEventListener('mouseup', sc._mu); });
    sc.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
    sc.onkeydown = e => { const cs = [...sc.querySelectorAll('.pchip')], i = cs.indexOf(document.activeElement); if (i < 0) return; let j = -1;
      if (e.key === 'ArrowRight') j = Math.min(cs.length - 1, i + 1); else if (e.key === 'ArrowLeft') j = Math.max(0, i - 1); else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = cs.length - 1;
      if (j >= 0) { e.preventDefault(); cs[j].focus(); cs[j].scrollIntoView({ inline:'nearest', block:'nearest', behavior:'smooth' }); } };
    sc.addEventListener('focusin', e => { if (e.target.scrollIntoView) e.target.scrollIntoView({ inline:'nearest', block:'nearest' }); });
    const mb = bar.querySelector('.pcmore'); if (mb) mb.onclick = () => { ddOpen = !ddOpen; ddQ = ''; paint.force = true; paint(); const q = p.querySelector('.pcq'); if (q) q.focus(); };
    if (focusF != null) { const f = [...sc.querySelectorAll('.pchip')].find(x => x.dataset.f === focusF); if (f) f.focus({ preventScroll:true }); }
    const q = p.querySelector('.pcq'); if (q) { q.oninput = () => { ddQ = q.value; const pos = q.selectionStart; paint.force = true; paint(); const n = p.querySelector('.pcq'); n.focus(); n.setSelectionRange(pos, pos); };
      q.onkeydown = e => { if (e.key === 'Enter') { const f = p.querySelector('.pcli'); if (f) pick(f.dataset.f); } else if (e.key === 'Escape') { e.stopPropagation(); ddOpen = false; paint.force = true; paint(); } else if (e.key === 'ArrowDown') { e.preventDefault(); const f = p.querySelector('.pcli'); if (f) f.focus(); } };
      p.querySelectorAll('.pcli').forEach(b => b.onkeydown = e => { const l = [...p.querySelectorAll('.pcli')], i = l.indexOf(b); if (e.key === 'ArrowDown') { e.preventDefault(); (l[i + 1] || b).focus(); } else if (e.key === 'ArrowUp') { e.preventDefault(); (i ? l[i - 1] : q).focus(); } }); }
  };
  const later = () => { if (!timer) timer = setTimeout(paint, painted ? (job.out.length > 300 ? 400 : 120) : 0); };
  p.innerHTML = shellHtml('<div class="spin"></div><div class="pnote">Asking your addons…</div>'); $('#pkx').onclick = closePicker;
  if (job.out.length || job.done) paint(); if (!job.done) { job.subs.add(later); }
}
(() => { const v = V(), P = $('#player');
  ['timeupdate', 'play', 'pause', 'volumechange', 'durationchange', 'progress'].forEach(e => v.addEventListener(e, syncUI));
  v.addEventListener('timeupdate', () => saveProg(false)); v.addEventListener('pause', () => saveProg(true)); v.addEventListener('ended', () => saveProg(true, true));
  window.addEventListener('beforeunload', () => saveProg(true));
  v.addEventListener('play', showUI); v.addEventListener('pause', showUI);
  v.addEventListener('waiting', () => bufShow(true)); v.addEventListener('playing', () => bufShow(false)); v.addEventListener('canplay', () => bufShow(false));
  v.addEventListener('loadedmetadata', drawCC);
  P.addEventListener('mousemove', showUI); P.addEventListener('touchstart', showUI);
  v.onclick = () => { if (!menuOpen()) toggle(); else closeMenus(); }; v.ondblclick = fullscreen;
  $('#pback').onclick = closePlayer; $('#pplay').onclick = $('#pplay2').onclick = toggle; $('#pm10').onclick = $('#pm10b').onclick = () => seek(-10); $('#pp10').onclick = $('#pp10b').onclick = () => seek(10);
  $('#pfs').onclick = fullscreen; $('#pvol').onclick = () => { v.muted = !v.muted; }; $('#pvr').oninput = e => { v.volume = +e.target.value; v.muted = false; };
  $('#pcc').onclick = e => { e.stopPropagation(); const was = $('#ccmenu').classList.contains('hidden'); closeMenus(); if (was) { drawCC(); $('#ccmenu').classList.remove('hidden'); } showUI(); };
  $('#pq').onclick = e => { e.stopPropagation(); const was = $('#qmenu').classList.contains('hidden'); closeMenus(); if (was) { drawQ($('#qmenu')); $('#qmenu').classList.remove('hidden'); } showUI(); };
  const menuBtn = (bid, mid, draw) => { $(bid).onclick = e => { e.stopPropagation(); const m = $(mid), was = m.classList.contains('hidden'); closeMenus(); if (was) { draw(m); m.classList.remove('hidden'); } showUI(); }; };
  const FITS = ['contain', 'cover', 'fill']; let fitI = 0;
  $('#paspect').onclick = () => { fitI = (fitI + 1) % FITS.length; V().style.objectFit = FITS[fitI]; toast('Video fit: ' + FITS[fitI]); showUI(); };
  const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  menuBtn('#pspeed', '#spmenu', m => { m.innerHTML = `<div class="ccm-h">Playback speed</div>` + RATES.map(r => `<div class="ccm-i ${V().playbackRate === r ? 'on' : ''}" data-r="${r}">${r === 1 ? 'Normal' : r + '×'}</div>`).join('');
    m.querySelectorAll('.ccm-i').forEach(e => e.onclick = ev => { ev.stopPropagation(); V().playbackRate = +e.dataset.r; toast('Speed: ' + (+e.dataset.r === 1 ? 'normal' : e.dataset.r + '×')); closeMenus(); showUI(); }); });
  menuBtn('#pcc2', '#submenu', () => drawCC());
  menuBtn('#paudio', '#amenu', () => drawCC());
  menuBtn('#pcloud', '#qmenu2', m => drawQ(m));
  menuBtn('#pinfo', '#imenu', m => {
    const v = V(), s = curSrc || {}, rows = [['Title', $('#ptitle').textContent]];
    if (s.from) rows.push(['Provider', s.from]);
    if (s.label) rows.push(['Source', s.label]);
    if (s.q) rows.push(['Quality', s.q]);
    if (v.videoWidth) rows.push(['Resolution', v.videoWidth + ' × ' + v.videoHeight]);
    rows.push(['Engine', tcOn ? 'compatibility (transcoding)' : ((att[attI] && att[attI].label) || 'direct')]);
    if (chain.length > 1) rows.push(['Source slot', (chainI + 1) + ' of ' + chain.length]);
    try { rows.push(['Host', new URL(s.url || curUrl).hostname]); } catch {}
    const d = D(); if (d && isFinite(d)) rows.push(['Duration', fmt(d)]);
    if (curSrc && curSrc.live) rows.push(['Mode', 'Live TV']);
    m.innerHTML = '<div class="ccm-h">Stream info</div>' + rows.map(r => `<div class="irow"><small>${esc(r[0])}</small><b>${esc(r[1])}</b></div>`).join(''); });
  $('#pnext').onclick = () => { if (seriesNav.nx && curSeries) curSeries.go(seriesNav.nx); };
  $('#peps').onclick = () => { if (curSeries) curSeries.open(); };
  const bar = $('#pbar'), at = e => { const r = bar.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); };
  bar.onmousemove = e => { const t = $('#ptip'); t.style.left = at(e) * 100 + '%'; t.textContent = fmt(at(e) * (D() || 0)); };
  let drag = false, dragT = 0; bar.onmousedown = e => { drag = true; dragT = at(e) * (D() || 0); if (!tcOn) setT(dragT); }; window.addEventListener('mousemove', e => { if (drag) { dragT = at(e) * (D() || 0); if (!tcOn) setT(dragT); } }); window.addEventListener('mouseup', () => { if (drag) { drag = false; if (tcOn) setT(dragT); } });
})();
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  const open = !$('#player').classList.contains('hidden'), v = V();
  if (e.key === 'Escape') { if (!$('#picker').classList.contains('hidden')) { closePicker(); return; } if (open) { if (menuOpen()) closeMenus(); else if (document.fullscreenElement) document.exitFullscreen(); else closePlayer(); } else if (!$('#cwmenu').classList.contains('hidden')) $('#cwmenu').classList.add('hidden'); else if (!$('#trailer').classList.contains('hidden')) { $('#trailer').classList.add('hidden'); $('#trailer').innerHTML=''; } else closeModal(); return; }
  if (e.key === '/' && !open && document.activeElement !== $('#search')) { e.preventDefault(); go('search'); return; }
  if (!open) return; showUI();
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); toggle(); } else if (k === 'n' && seriesNav.nx && curSeries) curSeries.go(seriesNav.nx); else if (k === 'q') $('#pq').click(); else if (k === 'i') $('#pinfo').click(); else if (k === 'j') seek(-10); else if (k === 'l') seek(10);
  else if (e.key === 'ArrowRight') { e.preventDefault(); seek(10); } else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(-10); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); v.volume = Math.min(1, v.volume + .1); $('#pvr').value = v.volume; } else if (e.key === 'ArrowDown') { e.preventDefault(); v.volume = Math.max(0, v.volume - .1); $('#pvr').value = v.volume; }
  else if (k === 'm') v.muted = !v.muted; else if (k === 'f') fullscreen();
  else if (k === 'c') { const tt = [...v.textTracks].filter(t => t.kind !== 'metadata'); if (tt.length) { const cur = tt.findIndex(t => t.mode === 'showing'); tt.forEach(t => t.mode = 'disabled'); if (cur + 1 < tt.length) tt[cur + 1].mode = 'showing'; drawCC(); toast(cur + 1 < tt.length ? 'Subtitles: ' + (tt[cur + 1].label || 'on') : 'Subtitles off'); } else toast('No subtitles available'); }
});
let tmdbHits = [], sT;
$('#search').oninput = () => {
  clearTimeout(sT); const q = $('#search').value.trim();
  if (q.length > 1 && providers.some(p => p.kind==='tmdb' && p.on)) sT = setTimeout(async () => {
    try { const j = await tm('/search/multi', { query:q }); tmdbHits = (j.results||[]).filter(x => x.media_type==='movie'||x.media_type==='tv').map(x => mapT(x, x.media_type==='tv'?'series':'movie')); catalogs = catalogs.filter(c => !c.search); catalogs.push({ provider:providers.find(p=>p.kind==='tmdb'), title:'TMDB search', sub:'', type:'search', search:true, items:tmdbHits }); render(); } catch {} }, 350);
  else if (!q) catalogs = catalogs.filter(c => !c.search); if (q && route !== 'search') { route = 'search'; } render(); };

const H = location.hash.slice(1); if (["movie","series","tv","pl","providers","updates","about","contact","settings","lib","search","downloads"].includes(H)) route = H;
nav();
Promise.all([pullProg(), pullConfig()]).then(() => {}).then(loadAll).then(async () => { if (H==="sample") { providers.push({ id:"msamp", kind:"m3u", name:"Sample list", text:await (await fetch("/sample.m3u")).text(), pasted:true, url:"", on:true }); await save(); await loadAll(); route="tv"; nav(); render(); } if (H==="open") openItem(catalogs[0].items[1]); if (H==="tmdb") openItem(catalogs.find(c=>c.provider.kind==="tmdb"&&c.type==="series").items[0]); });
$('#sback').onclick = () => go('settings');
$('#avatar').onclick = () => go('home');

/* ---------- horizontal rows: arrow buttons, drag and slim scrollbars ---------- */
function enhanceRows() {
  document.querySelectorAll('.row:not([data-rw]), .crow:not([data-rw])').forEach(row => {
    row.dataset.rw = '1'; const w = document.createElement('div'); w.className = 'rw'; row.parentNode.insertBefore(w, row); w.appendChild(row);
    const mk = dir => { const b = document.createElement('button'); b.className = 'rarr ' + (dir < 0 ? 'l' : 'r'); b.type = 'button'; b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${dir < 0 ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'}"/></svg>`; b.onclick = e => { e.stopPropagation(); row.scrollBy({ left: dir * Math.max(240, row.clientWidth * .8), behavior: 'smooth' }); }; w.appendChild(b); return b; };
    const L = mk(-1), R = mk(1), upd = () => { L.classList.toggle('off', row.scrollLeft < 8); R.classList.toggle('off', row.scrollLeft + row.clientWidth >= row.scrollWidth - 8); };
    row.addEventListener('scroll', upd, { passive: true }); new ResizeObserver(upd).observe(row); setTimeout(upd, 60); setTimeout(upd, 600);
    let down = false, sx = 0, sl = 0, moved = false;
    row.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse' || e.button !== 0) return; down = true; moved = false; sx = e.clientX; sl = row.scrollLeft; });
    window.addEventListener('pointermove', e => { if (!down) return; const dx = e.clientX - sx; if (Math.abs(dx) > 6) { moved = true; row.classList.add('dragging'); } if (moved) row.scrollLeft = sl - dx; });
    window.addEventListener('pointerup', () => { if (down) { down = false; row.classList.remove('dragging'); } });
    row.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
    row.addEventListener('wheel', e => { if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; }, { passive: true }); // vertical wheel keeps scrolling the page; shift+wheel and touchpad swipes scroll the row
  });
}
let enhQ = 0; new MutationObserver(() => { if (!enhQ) enhQ = requestAnimationFrame(() => { enhQ = 0; enhanceRows(); }); }).observe(document.body, { childList: true, subtree: true });
document.addEventListener('keydown', e => { if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); } });
document.addEventListener('mouseup', e => { if (e.button === 3) { e.preventDefault(); goBack(); } });

/* ---------- in-app updater: check -> background download -> "Restart to update" ---------- */
function updBar(html, btns = []) {
  let b = document.getElementById('updbar'); if (!b) { b = document.createElement('div'); b.id = 'updbar'; document.body.appendChild(b); }
  if (html === null) { b.remove(); return; }
  b.innerHTML = `<div class="ut">${html}</div><div class="ub">${btns.map((x, i) => `<button class="${x[2] || ''}" data-u="${i}">${x[0]}</button>`).join('')}</div>`;
  b.querySelectorAll('[data-u]').forEach(el => el.onclick = btns[+el.dataset.u][1]);
}
let updBusy = false;
const updMsg = (t, ready) => { const m = document.getElementById('umsg'); if (m) m.textContent = t; const r = document.getElementById('urestart2'); if (r) { r.style.display = ready ? '' : 'none'; r.onclick = updRestart; } };
async function updRestart() { updBar(`<div class="spin"></div><b>Restarting…</b>`); await fetch('/api/update/apply', { method: 'POST' }); const r = await (await fetch('/api/restart', { method: 'POST' })).json().catch(() => ({})); if (!r.restarted) setTimeout(() => location.reload(), 600); }
async function updRun(force) {
  if (updBusy) return; updBusy = true; if (force) updMsg('Checking for updates…');
  try {
    const st = await lget('/api/status').catch(() => ({})); if (!st.feed && !force) return;
    const u = await lget('/api/update/check');
    if (!u.newer) { if (force) { toast('You are up to date (v' + st.content + ')'); updMsg('You are up to date (v' + st.content + ').'); } return; }
    if (u.needsReinstall) { updMsg('v' + u.version + ' needs a full re-download.'); } if (u.needsReinstall) return updBar(`<b>Prime OSS v${esc(u.version)} is available</b><small>This one needs a full re-download (the app shell changed).</small>`, [['Dismiss', () => updBar(null), 'ghost']]);
    updMsg('Update v' + u.version + ' found. Downloading…');
    updBar(`<div class="spin"></div><div><b>Updating to v${esc(u.version)}…</b><small>Downloading in the background. Keep watching, nothing is interrupted.</small></div>`);
    const d = await (await fetch('/api/update/download', { method: 'POST' })).json(); if (d.error) throw new Error(d.error);
    updMsg('Update v' + u.version + ' is ready. Restart to use it.', true);
    updBar(`<div><b>Update v${esc(u.version)} is ready</b><small>${esc(u.notes || 'Restart Prime OSS to use it.')}</small></div>`,
      [['Restart now', updRestart],
       ['Later', () => updBar(null), 'ghost']]);
  } catch (e) { updMsg('Could not update: ' + e.message); if (force) toast('Update failed: ' + e.message); updBar(`<div><b>Update failed</b><small>${esc(e.message)}</small></div>`, [['Retry', () => { updBusy = false; updRun(true); }], ['Dismiss', () => updBar(null), 'ghost']]); }
  finally { updBusy = false; }
}
setTimeout(() => updRun(false), 3500); setInterval(() => { if (!document.getElementById('updbar')) updRun(false); }, 6 * 3600 * 1000);

/* ---------- poster fallback: retry a blocked image through the local proxy, else show initials ---------- */
const POSTER_OK = new Map();
function fixPoster(el) {
  if (el.__pf) return; const m = /url\(["']?([^"')]+)["']?\)/.exec(el.style.backgroundImage || ''); if (!m || !m[1] || m[1].startsWith('/api/')) return; el.__pf = 1; const u = m[1].replace(/&amp;/g, '&');
  const nopic = () => { el.style.backgroundImage = ''; if (!el.querySelector('.ph')) { const s = document.createElement('span'); s.className = 'ph'; s.textContent = (el.parentElement.querySelector('.t') || { textContent: '?' }).textContent.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase(); el.appendChild(s); } };
  const probe = (src, ok, bad) => { const i = new Image(); i.onload = () => ok(src); i.onerror = bad; i.referrerPolicy = 'no-referrer'; i.src = src; };
  if (POSTER_OK.has(u)) { const v = POSTER_OK.get(u); return v ? (v !== u && (el.style.backgroundImage = `url('${v}')`)) : nopic(); }
  probe(u, () => POSTER_OK.set(u, u), () => probe('/api/proxy?url=' + encodeURIComponent(u), p => { POSTER_OK.set(u, p); el.style.backgroundImage = `url('${p}')`; }, () => { POSTER_OK.set(u, ''); nopic(); }));
}
new MutationObserver(ms => { for (const m of ms) m.addedNodes.forEach(n => { if (n.nodeType !== 1) return; (n.matches && n.matches('.card .poster') ? [n] : [...n.querySelectorAll('.card .poster')]).forEach(fixPoster); }); }).observe(document.body, { childList: true, subtree: true });
