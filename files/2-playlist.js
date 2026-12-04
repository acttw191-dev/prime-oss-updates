/* My Playlist: one dedicated view per M3U / Xtream provider.
   Live TV (with now-playing from EPG), Movies, Series, Favorites, Recently watched, groups sidebar, search. */
const PL = LS.get('pl:state', { pid: null, tab: 'tv', cat: {} });
const plSave = () => LS.set('pl:state', { pid: PL.pid, tab: PL.tab, cat: PL.cat });
let plQ = '', plLimit = 120, plEpg = {}, plEpgBusy = {}, plXml = {};
const plList = () => providers.filter(p => p.kind === 'm3u');
const plFav = pid => LS.get('plfav:' + pid, []);
const plRec = pid => LS.get('plrec:' + pid, []);
const plIsFav = it => plFav(it.pid).includes(it.id);
function plToggleFav(it) { let f = plFav(it.pid); f = f.includes(it.id) ? f.filter(x => x !== it.id) : [it.id, ...f]; LS.set('plfav:' + it.pid, f); }
function plAddRec(it) { const r = [it.id, ...plRec(it.pid).filter(x => x !== it.id)].slice(0, 40); LS.set('plrec:' + it.pid, r); }
const plIcon = { heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>', clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>' };

/* Xtream details are derived from the credentials in the link (get.php?username=&password= or /live/user/pass/id.ts) */
function plXtream(p) {
  try {
    const u = new URL(p.url || ''); const user = u.searchParams.get('username'), pass = u.searchParams.get('password');
    if (user && pass && /get\.php|player_api\.php|panel_api\.php/.test(u.pathname)) return { origin: u.origin, user, pass };
  } catch {}
  if ((m3uMeta[p.id] || {}).tvg) return null;   // an XMLTV guide is given: use it
  const first = (m3uData[p.id] || []).find(i => /\/(live|movie|series)\/[^/]+\/[^/]+\/\d+/.test(i.url || ''));
  if (first) { const m = first.url.match(/^(https?:\/\/[^/]+)\/(?:live|movie|series)\/([^/]+)\/([^/]+)\/\d+/); if (m) return { origin: m[1], user: decodeURIComponent(m[2]), pass: decodeURIComponent(m[3]) }; }
  return null;
}
const plStreamId = it => { const m = String(it.url || '').match(/\/live\/[^/]+\/[^/]+\/(\d+)(?:\.\w+)?(?:\?|$)/); return m ? m[1] : ''; };
const b64 = s => { try { return decodeURIComponent(escape(atob(s))); } catch { try { return atob(s); } catch { return s; } } };
const hhmm = t => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/* ---- EPG: returns { title, next, start, end } or null ---- */
function plNow(it) {
  const e = plEpg[it.pid + '|' + it.id]; if (!e) return null; const n = Date.now() / 1000;
  const cur = e.find(x => x[0] <= n && x[1] > n); if (!cur) return null;
  const nx = e.find(x => x[0] >= cur[1]);
  return { title: cur[2], start: cur[0], end: cur[1], next: nx ? nx[2] : '' };
}
async function plLoadEpg(p, items) {
  const key = x => p.id + '|' + x.id;
  const xt = plXtream(p);
  if (xt) {
    const todo = items.filter(i => plStreamId(i) && !(key(i) in plEpgBusy)).slice(0, 40);
    let k = 0;
    const worker = async () => { while (k < todo.length) { const it = todo[k++]; plEpgBusy[key(it)] = 1;
      try { const j = await jget(`${xt.origin}/player_api.php?username=${encodeURIComponent(xt.user)}&password=${encodeURIComponent(xt.pass)}&action=get_short_epg&stream_id=${plStreamId(it)}&limit=3`);
        plEpg[key(it)] = (j.epg_listings || []).map(l => [+l.start_timestamp, +l.stop_timestamp, b64(l.title || '')]).filter(l => l[1]);
        plPaintNow(it); } catch { plEpg[key(it)] = []; } } };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return;
  }
  const tvg = (m3uMeta[p.id] || {}).tvg;
  if (!tvg) return;
  if (!plXml[p.id]) plXml[p.id] = fetch('/api/epg?url=' + encodeURIComponent(tvg)).then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const data = await plXml[p.id];
  items.forEach(i => { const d = i.tvgId && data[i.tvgId]; if (d && d.length) plEpg[key(i)] = d; });
  items.forEach(plPaintNow);
}
function plPaintNow(it) {
  const el = document.querySelector(`.plch[data-id="${CSS.escape(it.id)}"] .pln`); if (!el) return; const n = plNow(it);
  if (!n) return;
  const pct = Math.max(0, Math.min(100, (Date.now() / 1000 - n.start) / (n.end - n.start) * 100));
  el.innerHTML = `<span class="plt">${esc(n.title)}</span><span class="plh">${hhmm(n.start)} – ${hhmm(n.end)}${n.next ? ' · Next: ' + esc(n.next) : ''}</span><i class="plb"><b style="width:${pct}%"></b></i>`;
}

/* ---- view ---- */
const plItems = p => m3uData[p.id] || [];
function plFilter(p) {
  const all = plItems(p), tab = PL.tab;
  let list;
  if (tab === 'fav') { const f = plFav(p.id); list = f.map(id => all.find(i => i.id === id)).filter(Boolean); }
  else if (tab === 'rec') { const r = plRec(p.id); list = r.map(id => all.find(i => i.id === id)).filter(Boolean); }
  else list = all.filter(i => i.type === tab);
  const cats = new Map(); list.forEach(i => { const g = i.group || 'Other'; cats.set(g, (cats.get(g) || 0) + 1); });
  const cat = PL.cat[p.id + tab] || '';
  let shown = cat && cats.has(cat) ? list.filter(i => (i.group || 'Other') === cat) : list;
  const q = plQ.trim().toLowerCase();
  if (q) shown = shown.filter(i => (i.name.toLowerCase().includes(q) || plClean(i.name).name.toLowerCase().includes(q)) || (i.group || '').toLowerCase().includes(q));
  if (tab === 'tv') shown = [...shown].sort((a, b) => (a.chno || 1e9) - (b.chno || 1e9));
  return { list, cats: [...cats.entries()].sort((a, b) => plClean(a[0]).name.localeCompare(plClean(b[0]).name)), cat, shown };
}
const PL_SEP = '[\\u2500-\\u259F\\u2502\\u2503\\uFF5C|:\\u00BB\\u203A\\u2022\\u25CF\\-\\u2013\\u2014]+';
const plClean = (s) => { s = String(s || '').replace(/[\u200B-\u200F\uFEFF\uFFFD]/g, '').replace(/\s+/g, ' ').trim();
  const m = s.match(new RegExp('^([\\p{L}\\p{N}+ ]{2,8}?)\\s*' + PL_SEP + '\\s*(.+)$', 'u'));
  if (m) return { tag: m[1].trim(), name: m[2].replace(new RegExp('^' + PL_SEP + '\\s*'), '').trim() };
  return { tag: '', name: s.replace(new RegExp('^' + PL_SEP + '\\s*'), '').trim() }; };
const plTagHtml = t => t ? `<span class="pltag">${esc(t)}</span>` : '';
const plLogo = it => it.poster ? `<img src="${esc(it.poster)}" loading="lazy" onerror="this.remove()">` : '';
const plInit = it => esc(String(it.name || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase());
function plChannel(it, i) {
  return `<div class="plch" data-id="${esc(it.id)}"><div class="pll"><span>${plInit(it)}</span>${plLogo(it)}</div>
  <div class="plm"><div class="plname">${it.chno ? `<small>${it.chno}</small>` : ''}${plTagHtml(plClean(it.name).tag)}${esc(plClean(it.name).name)}</div><div class="pln"><span class="plh">${esc(plClean(it.group || 'Live').name)}</span></div></div>
  <button class="plfv ${plIsFav(it) ? 'on' : ''}" data-fav="${esc(it.id)}" title="Favorite"><svg viewBox="0 0 24 24" fill="${plIsFav(it) ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">${plIcon.heart}</svg></button></div>`;
}
function plPoster(it, i) {
  return `<div class="card" data-id="${esc(it.id)}"><div class="poster" style="background-image:url('${esc(it.poster || '')}')">${it.poster ? '' : `<span class="ph">${plInit(it)}</span>`}
  <button class="plfv ${plIsFav(it) ? 'on' : ''}" data-fav="${esc(it.id)}" title="Favorite"><svg viewBox="0 0 24 24" fill="${plIsFav(it) ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">${plIcon.heart}</svg></button></div>
  <div class="t">${esc(plClean(it.name).name)}</div><div class="s">${esc(plClean(it.group || '').name || (it.type === 'series' ? ((it.videos || []).length + ' episodes') : ''))}</div></div>`;
}
function plPlayChannel(it) {
  plAddRec(it);
  play(it.url, it.name, { type: 'tv', id: null, name: it.name, poster: it.poster, itemId: it.id, pid: it.pid }, { headers: it.headers });
}
function renderPlaylist() {
  const v = $('#view'), lists = plList().filter(p => p.on);
  if (!lists.length) { v.innerHTML = `<div class="plpage"><h2>My Playlist</h2><div class="empty">No M3U list or Xtream login yet.<br>Open <b>Settings → Providers</b> to add one, then it shows up here with its own Live TV, Movies and Series.</div></div>`; return; }
  let p = lists.find(x => x.id === PL.pid); if (!p) { p = lists[0]; PL.pid = p.id; }
  if (!m3uData[p.id]) { v.innerHTML = '<div class="spin"></div>'; LOADERS.m3u(p).then(() => { if (route === 'pl') renderPlaylist(); }).catch(e => { v.innerHTML = `<div class="empty">Could not load ${esc(p.name)} (${esc(e.message)}).</div>`; }); return; }
  const all = plItems(p), cnt = t => all.filter(i => i.type === t).length;
  const tabs = [['tv', 'Live TV', cnt('tv')], ['movie', 'Movies', cnt('movie')], ['series', 'Series', cnt('series')], ['fav', 'Favorites', plFav(p.id).filter(id => all.some(i => i.id === id)).length], ['rec', 'Recently watched', plRec(p.id).filter(id => all.some(i => i.id === id)).length]];
  if (!tabs.some(t => t[0] === PL.tab)) PL.tab = 'tv';
  const f = plFilter(p), live = PL.tab === 'tv' || ((PL.tab === 'fav' || PL.tab === 'rec') && f.shown.every(i => i.type === 'tv') && f.shown.length);
  const shown = f.shown.slice(0, plLimit);
  v.innerHTML = `<div class="plpage">
   <div class="pltop"><h2>My Playlist</h2>
     ${lists.length > 1 ? `<div class="plsw">${lists.map(x => `<button class="${x.id === p.id ? 'on' : ''}" data-pl="${esc(x.id)}">${esc(x.name)}</button>`).join('')}</div>` : `<span class="plname1">${esc(p.name)}</span>`}
     <input id="plq" placeholder="Search in ${esc(p.name)}…" value="${esc(plQ)}"></div>
   <div class="pltabs">${tabs.map(([k, l, n]) => `<button class="${PL.tab === k ? 'on' : ''}" data-tab="${k}">${l}<small>${n}</small></button>`).join('')}</div>
   <div class="plbody"><aside class="plcats"><button class="${!f.cat ? 'on' : ''}" data-cat="">All<small>${f.list.length}</small></button>
     ${f.cats.map(([g, n]) => `<button class="${f.cat === g ? 'on' : ''}" data-cat="${esc(g)}"><span class="cn">${plTagHtml(plClean(g).tag)}${esc(plClean(g).name || g)}</span><small>${n}</small></button>`).join('')}</aside>
     <div class="plmain">${shown.length ? (live ? `<div class="plchs">${shown.map(plChannel).join('')}</div>` : `<div class="plgrid">${shown.map(plPoster).join('')}</div>`)
       : `<div class="empty">${PL.tab === 'fav' ? 'No favorites yet. Tap the heart on a channel, movie or series.' : PL.tab === 'rec' ? 'Nothing watched from this playlist yet.' : plQ ? 'No match for “' + esc(plQ) + '”.' : 'Nothing in this section.'}</div>`}
       ${f.shown.length > plLimit ? `<div style="text-align:center;margin:22px"><button class="pill" id="plmore">Show more (${f.shown.length - plLimit})</button></div>` : ''}</div></div></div>`;
  const byId = id => all.find(i => i.id === id);
  v.querySelectorAll('[data-pl]').forEach(b => b.onclick = () => { PL.pid = b.dataset.pl; plLimit = 120; plQ = ''; plSave(); renderPlaylist(); });
  v.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { PL.tab = b.dataset.tab; plLimit = 120; plSave(); renderPlaylist(); });
  v.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => { PL.cat[p.id + PL.tab] = b.dataset.cat; plLimit = 120; plSave(); renderPlaylist(); });
  const q = $('#plq'); q.oninput = () => { plQ = q.value; plLimit = 120; clearTimeout(q.t); q.t = setTimeout(() => { const pos = q.selectionStart; renderPlaylist(); const n = $('#plq'); n.focus(); n.setSelectionRange(pos, pos); }, 180); };
  const more = $('#plmore'); if (more) more.onclick = () => { plLimit += 240; const y = v.scrollTop; renderPlaylist(); v.scrollTop = y; };
  v.querySelectorAll('.plfv').forEach(b => b.onclick = e => { e.stopPropagation(); const it = byId(b.dataset.fav); if (!it) return; plToggleFav(it); const y = v.scrollTop; renderPlaylist(); v.scrollTop = y; });
  v.querySelectorAll('.plch').forEach(c => c.onclick = () => { const it = byId(c.dataset.id); if (it) plPlayChannel(it); });
  v.querySelectorAll('.plgrid .card').forEach(c => c.onclick = () => { const it = byId(c.dataset.id); if (it) { plAddRec(it); openItem(it); } });
  const chans = shown.filter(i => i.type === 'tv'); chans.forEach(plPaintNow);
  if (chans.length) plLoadEpg(p, chans).catch(() => {});
}
