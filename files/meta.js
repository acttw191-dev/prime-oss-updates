/* Metadata for the user's own M3U / Xtream titles: name cleaning, episode detection (Latin + Arabic),
   Xtream series API, and matching against Cinemeta / catalog addons / TMDB for poster, cast, logo, trailers. */
const AR_DIG = { '٠':0,'١':1,'٢':2,'٣':3,'٤':4,'٥':5,'٦':6,'٧':7,'٨':8,'٩':9,'۰':0,'۱':1,'۲':2,'۳':3,'۴':4,'۵':5,'۶':6,'۷':7,'۸':8,'۹':9 };
const latinDigits = s => String(s || '').replace(/[٠-٩۰-۹]/g, c => AR_DIG[c]);
const stripAr = s => s.replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآ]/g, 'ا');
const QUAL = /\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|fhd|hd|sd|hdr10?|hdr|hevc|x265|x264|h\.?26[45]|bluray|blu-?ray|web-?dl|web-?rip|brrip|bdrip|hdrip|dvdrip|hdtv|hdcam|cam|aac|ac3|dts|atmos|10bit|remux|multi|dual)\b/gi;
const LANGTAG = '(?:AR|ARA|ARB|ARABIC|EN|ENG|FR|TR|IN|HI|MULTI|4K|UHD|FHD|HD|SD|VIP|NF|NETFLIX|TOP|NEW|VOD|MOVIES?|SERIES|عربي|عربى)';
function cleanTitle(raw) {
  let s = stripAr(latinDigits(raw)).replace(/[_.]+(?=[\p{L}\p{N}])/gu, ' ');
  for (let i = 0; i < 3; i++) s = s.replace(new RegExp('^\\s*[\\[\\(|{]?\\s*' + LANGTAG + '\\s*[\\]\\)|}:\\-–—]+\\s*', 'i'), '');
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ').replace(new RegExp('\\s*[|\\-–—:]\\s*' + LANGTAG + '\\s*$', 'i'), '');
  let year = ''; s = s.replace(/[\(\[]?\b(19\d\d|20[0-4]\d)\b[\)\]]?/g, (m, y) => { year = y; return ' '; });
  s = s.replace(QUAL, ' ').replace(/(?:^|\s)(مترجم[ةه]?|مدبلج[ةه]?|اون لاين|اونلاين|كامل[ةه]?|جديد|حصري)(?=\s|$)/g, ' ').replace(/^\s*(فيلم|مسلسل|انمي)\s+/, '');
  s = s.replace(/[\(\)\[\]{}|]+/g, ' ').replace(/\s*[-–—:]+\s*$/, '').replace(/\s+/g, ' ').trim();
  return { title: s || String(raw).trim(), year };
}
/* returns { show, s, e } or null (Latin: S01E02 / 1x02 / Season 2 Episode 3; Arabic: الموسم 2 الحلقة 3, الحلقة 3) */
function parseEp(name) {
  const n = latinDigits(name);
  const SEP = '[\\s._\\-–|:,،]*';
  const pats = [
    [new RegExp('^(.*?)' + SEP + 'S(\\d{1,2})\\s?[.\\-_ ]?E(\\d{1,3})', 'i'), 1, 2, 3],
    [new RegExp('^(.*?)' + SEP + '(?:Season|Seas\\.?|الموسم|موسم)\\s*(\\d{1,2})' + SEP + '(?:Episode|Ep\\.?|E|الحلقة|الحلقه|حلقة|حلقه)\\s*(\\d{1,3})', 'i'), 1, 2, 3],
    [new RegExp('^(.*?)' + SEP + '(\\d{1,2})x(\\d{2,3})\\b', 'i'), 1, 2, 3],
    [new RegExp('^(.*?)' + SEP + '(?:الحلقة|الحلقه|حلقة|حلقه)\\s*(\\d{1,3})(?!\\d)(?:.*?(?:الموسم|موسم)\\s*(\\d{1,2}))?', 'i'), 1, 0, 2]
  ];
  for (let i = 0; i < pats.length; i++) { const [re, a, b, c] = pats[i], m = n.match(re); if (!m) continue;
    const show = cleanTitle(name.slice(0, m[a].length)).title; if (!show) continue;
    return { show, s: b ? +m[b] : (m[3] ? +m[3] : 1), e: +m[c] }; }
  const m = n.match(/^(.*?)[\s._\-–|:]+(?:Episode|Ep\.?)\s*(\d{1,3})\b/i);
  return m && m[1].trim() ? { show: cleanTitle(name.slice(0, m[1].length)).title, s: 1, e: +m[2] } : null;
}

/* ---- Xtream ---- */
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
const xtApi = (xt, action, extra = '') => jget(`${xt.origin}/player_api.php?username=${encodeURIComponent(xt.user)}&password=${encodeURIComponent(xt.pass)}&action=${action}${extra}`);
async function addXtreamSeries(p) {
  const xt = plXtream(p); if (!xt) return;
  try {
    const [list, cats] = await withTimeout(Promise.all([xtApi(xt, 'get_series'), xtApi(xt, 'get_series_categories').catch(() => [])]), 15000);
    if (!Array.isArray(list) || !list.length) return;
    const cn = {}; (Array.isArray(cats) ? cats : []).forEach(c => { cn[c.category_id] = c.category_name; });
    const have = new Set(m3uData[p.id].filter(i => i.type === 'series').map(i => i.name.toLowerCase()));
    list.forEach(s => { if (!s.name || have.has(String(s.name).toLowerCase())) return;
      const bd = Array.isArray(s.backdrop_path) ? s.backdrop_path[0] : s.backdrop_path;
      m3uData[p.id].push({ id: 'm3u:' + p.id + ':xs' + s.series_id, type: 'series', name: String(s.name).trim(), poster: s.cover || '', background: bd || '', description: s.plot || '', genres: s.genre ? String(s.genre).split(/[,/]/).map(x => x.trim()).filter(Boolean) : [],
        releaseInfo: (s.releaseDate || s.release_date || '').slice(0, 4), imdbRating: s.rating && +s.rating ? (+s.rating).toFixed(1) : '', src: 'm3u', pid: p.id, xsid: s.series_id, group: cn[s.category_id] || 'Series', videos: [], youtube: s.youtube_trailer || '' }); });
  } catch {}
}
async function xtreamEpisodes(it) {
  const p = providers.find(x => x.id === it.pid), xt = p && plXtream(p); if (!xt) return { videos: [] };
  const j = await withTimeout(xtApi(xt, 'get_series_info', '&series_id=' + it.xsid), 15000);
  const info = j.info || {}, videos = [];
  const eps = j.episodes || {};
  (Array.isArray(eps) ? eps.map((l, i) => [i + 1, l]) : Object.entries(eps)).forEach(([sn, list]) => (list || []).forEach(e => {
    const inf = e.info || {}, ext = e.container_extension || 'mp4', n = +e.episode_num || 0;
    videos.push({ season: +(e.season || sn) || 1, episode: n || undefined, id: 'xe:' + p.id + ':' + e.id, title: e.title && !/^\s*$/.test(e.title) ? e.title : 'Episode ' + n, url: `${xt.origin}/series/${encodeURIComponent(xt.user)}/${encodeURIComponent(xt.pass)}/${e.id}.${ext}`,
      thumbnail: inf.movie_image || '', overview: inf.plot || '', released: inf.releasedate || inf.release_date || '', runtime: inf.duration ? String(inf.duration).replace(/^00:/, '') : '' });
  }));
  return { videos, info };
}
async function xtreamVodInfo(it) {
  const p = providers.find(x => x.id === it.pid), xt = p && plXtream(p); const m = String(it.url || '').match(/\/movie\/[^/]+\/[^/]+\/(\d+)/); if (!xt || !m) return null;
  try { const j = await withTimeout(xtApi(xt, 'get_vod_info', '&vod_id=' + m[1]), 8000); return j.info || null; } catch { return null; }
}

/* ---- matching against online catalogs ---- */
const norm = s => stripAr(latinDigits(s)).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const isAr = s => (String(s).match(/[\u0600-\u06FF]/g) || []).length > String(s).length / 3;
async function searchCandidates(title, type) {
  const t = type === 'movie' ? 'movie' : 'series', q = encodeURIComponent(title), out = [];
  const jobs = [];
  jobs.push(withTimeout(jget(`https://v3-cinemeta.strem.io/catalog/${t}/top/search=${q}.json`), 5000).then(j => (j.metas || []).forEach(m => out.push({ ...m, src: 'addon', pid: 'cinemeta' }))).catch(() => {}));
  providers.filter(p => p.on && p.kind === 'addon' && p.manifest && !/cinemeta/i.test(p.url)).forEach(p => (p.manifest.catalogs || []).filter(c => c.type === t && (c.extra || []).some(x => x.name === 'search') && !(c.extra || []).some(x => x.isRequired && x.name !== 'search')).slice(0, 1).forEach(c =>
    jobs.push(withTimeout(jget(`${base(p)}/catalog/${t}/${c.id}/search=${q}.json`), 5000).then(j => (j.metas || []).forEach(m => out.push({ ...m, src: 'addon', pid: p.id }))).catch(() => {}))));
  if (cfg && cfg.tmdbKeySet) jobs.push(withTimeout(tm('/search/' + (t === 'movie' ? 'movie' : 'tv'), { query: title, language: isAr(title) ? 'ar' : 'en-US' }), 6000).then(j => (j.results || []).slice(0, 8).forEach(x => out.push(mapT(x, t)))).catch(() => {}));
  await Promise.all(jobs); return out;
}
function pickMatch(cands, title, year) {
  const nt = norm(title); if (!nt) return null; let best = null, score = 0;
  for (const c of cands) { const nc = norm(c.name), cy = String(c.releaseInfo || c.year || '').slice(0, 4);
    let s = 0; if (nc === nt) s = 10; else if (nt.length > 4 && (nc.startsWith(nt) || nt.startsWith(nc)) && Math.min(nc.length, nt.length) / Math.max(nc.length, nt.length) > .7) s = 6; if (!s) continue;
    if (year && cy) s += Math.abs(+cy - +year) <= 1 ? 3 : -4; if (c.poster) s += .5; if (s > score) { score = s; best = c; } }
  return score >= 6 ? best : null;
}

/* match a title to Cinemeta / catalog addons / TMDB and merge poster, logo, cast, trailers, episodes into x. keep = fields that must stay the provider's. */
async function matchOnline(it, x, keep) {
  if (!['movie', 'series', 'other'].includes(it.type)) return x;
  const { title, year } = cleanTitle(it.name);
  try {
    const run = async () => { const cands = it.type === 'other' ? (await Promise.all([searchCandidates(title, 'series'), searchCandidates(title, 'movie')])).flat() : await searchCandidates(title, it.type); const hit = pickMatch(cands, title, year || x.releaseInfo); if (!hit) return null; return getMeta(hit); };
    const m = await withTimeout(run(), 9000);
    if (m && m.name) {
      const merged = { ...x, ...Object.fromEntries(Object.entries(m).filter(([k, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && k !== 'videos')), ...keep };
      merged.matched = m.id; if (keep && keep.src === 'addon') { merged.origId = it.id; merged.origType = it.type; } if (it.type === 'other') merged.type = m.type === 'movie' ? 'movie' : 'series';
      if (x.castList && !(m.castList || []).length) merged.castList = x.castList;
      if (merged.type === 'series') {
        const mine = x.videos || [];
        if (mine.length) merged.videos = mine.map(v => { const o = (m.videos || []).find(y => +y.season === v.season && +(y.episode ?? y.number) === v.episode);
          return o ? { ...v, title: generic(v.title) || !v.title ? (o.title || o.name || v.title) : v.title, thumbnail: v.thumbnail || o.thumbnail || o.thumb || '', overview: v.overview || o.overview || o.description || '', released: v.released || o.released || o.firstAired || '' } : v; });
        else merged.videos = (m.videos || []).map(v => ({ ...v, altId: keep.src === 'addon' ? `${it.id}:${v.season}:${v.episode ?? v.number}` : undefined }));
      }
      return merged;
    }
  } catch {}
  return x;
}
const metaCache = {};
const generic = t => !t || /^\s*(episode|ep\.?|e\d+|حلقة|الحلقة|الحلقه|حلقه)\s*\d*\s*$/i.test(latinDigits(t));
async function enrichLocal(it) {
  if (metaCache[it.id]) return metaCache[it.id];
  let x = { ...it };
  const { title, year } = cleanTitle(it.name); x.localName = it.name;
  let xinfo = null;
  if (it.xsid) { try { const r = await xtreamEpisodes(it); x.videos = r.videos; xinfo = r.info; } catch {} }
  else if (it.type === 'movie') xinfo = await xtreamVodInfo(it);
  if (xinfo) { const bd = Array.isArray(xinfo.backdrop_path) ? xinfo.backdrop_path[0] : xinfo.backdrop_path;
    x.poster = x.poster || xinfo.cover || xinfo.movie_image || ''; x.background = x.background || bd || ''; x.description = x.description || xinfo.plot || xinfo.description || '';
    if (xinfo.genre && !(x.genres || []).length) x.genres = String(xinfo.genre).split(/[,/]/).map(s => s.trim()).filter(Boolean);
    x.releaseInfo = x.releaseInfo || String(xinfo.releasedate || xinfo.releaseDate || '').slice(0, 4); if (!x.imdbRating && +xinfo.rating) x.imdbRating = (+xinfo.rating).toFixed(1);
    if (xinfo.duration && !x.runtime) x.runtime = String(xinfo.duration).replace(/^00:/, '');
    if (xinfo.cast) x.castList = String(xinfo.cast).split(/[,،]/).map(n => ({ name: n.trim(), role: '', photo: '' })).filter(c => c.name).slice(0, 20);
    const yt = xinfo.youtube_trailer || x.youtube; if (yt) x.trailerIds = [String(yt).replace(/^.*[?&]v=|^.*youtu\.be\//, '')];
    x.xinfoOk = true; }
  x = await matchOnline(it, x, { id: it.id, pid: it.pid, src: 'm3u', url: it.url, headers: it.headers, group: it.group, type: it.type, xsid: it.xsid, localName: it.name });
  if (!x.background) x.background = x.poster || '';
  metaCache[it.id] = x; return x;
}

/* ---- Xtream Codes: JSON player_api.php instead of the huge m3u_plus download ---- */
const xtFromUrl = u => { try { const x = new URL(u || ''); const user = x.searchParams.get('username'), pass = x.searchParams.get('password'); if (user && pass && /get\.php|player_api\.php|panel_api\.php|xmltv\.php/.test(x.pathname)) return { origin: x.origin, user, pass }; } catch {} return null; };
const maskCreds = (s, xt) => { let t = String(s || ''); if (xt) for (const v of [xt.user, xt.pass, encodeURIComponent(xt.user), encodeURIComponent(xt.pass)]) if (v && v.length > 1) t = t.split(v).join('***'); return t.replace(/\s+/g, ' ').trim().slice(0, 200); };
async function fetchText(url, ms, xt) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms || 40000);
  try { const r = await fetch(px(url), { signal: ac.signal }); const text = await r.text(); return { status: r.status, text }; }
  catch (e) { const err = new Error(e.name === 'AbortError' ? 'the server did not answer within ' + Math.round((ms || 40000) / 1000) + ' s' : String(e.message || e)); err.net = true; throw err; }
  finally { clearTimeout(t); }
}
async function xtJson(xt, action, extra = '', ms) {
  const url = `${xt.origin}/player_api.php?username=${encodeURIComponent(xt.user)}&password=${encodeURIComponent(xt.pass)}${action ? '&action=' + action : ''}${extra}`;
  const { status, text } = await fetchText(url, ms || 60000, xt);
  let j; try { j = JSON.parse(text); } catch { const e = new Error(`the server answered HTTP ${status} but not JSON: "${maskCreds(text, xt) || 'empty response'}"`); e.soft = true; throw e; }
  if (status >= 400) { const e = new Error(`HTTP ${status}: "${maskCreds(text, xt)}"`); e.soft = true; throw e; }
  return j;
}
async function loadXtream(p, xt) {
  const head = await xtJson(xt, '', '', 25000), ui = head.user_info;
  if (!ui) { const e = new Error(`the server does not look like Xtream Codes: "${maskCreds(JSON.stringify(head), xt)}"`); e.soft = true; throw e; }
  if (String(ui.auth) === '0') { const e = new Error('login refused by the server (auth: 0). Check the username and password' + (ui.message ? ' · server says: ' + maskCreds(ui.message, xt) : '')); e.fatal = true; throw e; }
  if (/expired|banned|disabled/i.test(ui.status || '')) { const e = new Error(`account ${String(ui.status).toLowerCase()}` + (+ui.exp_date ? ' (' + new Date(ui.exp_date * 1000).toLocaleDateString() + ')' : '')); e.fatal = true; throw e; }
  const get = (a) => xtJson(xt, a).catch(() => []);
  const [lc, ls, vc, vs] = await Promise.all([get('get_live_categories'), get('get_live_streams'), get('get_vod_categories'), get('get_vod_streams')]);
  const cn = l => { const m = {}; (Array.isArray(l) ? l : []).forEach(c => { m[c.category_id] = c.category_name; }); return m; }, lcn = cn(lc), vcn = cn(vc);
  const U = `${xt.origin}`, C = `${encodeURIComponent(xt.user)}/${encodeURIComponent(xt.pass)}`, items = [];
  (Array.isArray(ls) ? ls : []).forEach(s => { if (!s.stream_id) return; const url = `${U}/live/${C}/${s.stream_id}.ts`;
    items.push({ id: 'm3u:' + p.id + ':' + url, type: 'tv', name: String(s.name || 'Channel').trim(), poster: s.stream_icon || '', tvgId: s.epg_channel_id || '', src: 'm3u', pid: p.id, url, group: lcn[s.category_id] || 'Live', chno: +s.num || 0 }); });
  (Array.isArray(vs) ? vs : []).forEach(s => { if (!s.stream_id) return; const url = `${U}/movie/${C}/${s.stream_id}.${s.container_extension || 'mp4'}`;
    items.push({ id: 'm3u:' + p.id + ':' + url, type: 'movie', name: String(s.name || 'Movie').trim(), poster: s.stream_icon || '', src: 'm3u', pid: p.id, url, group: vcn[s.category_id] || 'Movies', imdbRating: +s.rating ? (+s.rating).toFixed(1) : '', releaseInfo: s.added && +s.added ? '' : '' }); });
  m3uData[p.id] = items; await addXtreamSeries(p);
  if (!items.length && !m3uData[p.id].length) throw Object.assign(new Error('logged in, but the account has no channels, movies or series'), { fatal: true });
  return m3uData[p.id];
}
