import {
  classify, parseM3U8, formatBytes, formatDuration, sanitizeName,
  getSettings, buildPath, sniffFormat
} from './lib.js';

const $ = id => document.getElementById(id);
const state = { tab: null, title: 'video', items: new Map(), blobSeen: false, loading: true, raf: 0 };

$('refresh').addEventListener('click', collect);
setupSettings();

// ---------- Réglages ----------

async function setupSettings() {
  const s = await getSettings();
  $('folder').value = s.folder;
  $('askWhere').checked = s.askWhere;
  $('convertMp4').checked = s.convertMp4;
  $('settingsBtn').addEventListener('click', () => {
    const open = $('settings').hidden;
    $('settings').hidden = !open;
    $('settingsBtn').classList.toggle('active', open);
  });
  let t;
  const save = async () => {
    await chrome.storage.sync.set({
      folder: $('folder').value.trim(),
      askWhere: $('askWhere').checked,
      convertMp4: $('convertMp4').checked
    });
    $('saved').textContent = 'Enregistré ✔';
    clearTimeout(t);
    t = setTimeout(() => { $('saved').textContent = ''; }, 1500);
  };
  $('folder').addEventListener('change', save);
  $('askWhere').addEventListener('change', save);
  $('convertMp4').addEventListener('change', save);
}
for (const id of ['reload', 'reload2']) {
  $(id).addEventListener('click', async e => {
    e.preventDefault();
    await chrome.tabs.reload(state.tab.id);
    window.close();
  });
}

init();

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab;
  state.title = tab?.title || 'video';
  await collect();
}

// ---------- Collecte ----------

async function collect() {
  state.items.clear();
  state.blobSeen = false;
  state.loading = true;
  render();
  const tabId = state.tab.id;

  const [domRes, net] = await Promise.all([
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanDom }).catch(() => []),
    chrome.runtime.sendMessage({ type: 'getMedia', tabId }).catch(() => [])
  ]);

  for (const fr of domRes || []) {
    const r = fr?.result;
    if (!r) continue;
    if (fr.frameId === 0 && r.title) state.title = r.title;
    for (const it of r.items) {
      if (it.src.startsWith('blob:')) { state.blobSeen = true; continue; }
      if (!/^https?:/.test(it.src)) continue;
      const kind = classify(it.src, it.type);
      if (!kind && it.og) continue;
      upsert(it.src, {
        kind: kind || 'file', duration: it.duration, width: it.width, height: it.height,
        poster: it.poster, mime: it.type
      });
    }
  }
  for (const n of net || []) upsert(n.url, { kind: n.kind, size: n.size, mime: n.mime });

  state.loading = false;
  render();

  await Promise.all([...state.items.values()].map(enrich));

  // Les pistes audio séparées sont rattachées à leur vidéo : on ne les liste pas à part
  const audioUrls = new Set([...state.items.values()].map(i => i.audioUrl).filter(Boolean));
  for (const u of audioUrls) state.items.delete(u);
  render();
}

// Exécutée DANS la page (et dans chaque iframe)
function scanDom() {
  const items = [];
  for (const v of document.querySelectorAll('video')) {
    const cur = v.currentSrc || v.src || '';
    const meta = {
      duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null,
      width: v.videoWidth || null, height: v.videoHeight || null, poster: v.poster || null
    };
    const srcs = new Map();
    if (cur) srcs.set(cur, '');
    for (const s of v.querySelectorAll('source')) if (s.src) srcs.set(s.src, s.type || '');
    for (const [src, type] of srcs) {
      items.push(src === cur ? { src, type, ...meta } : { src, type, poster: meta.poster });
    }
  }
  for (const m of document.querySelectorAll('meta[property^="og:video"]')) {
    const p = m.getAttribute('property');
    if (/^og:video(:url|:secure_url)?$/.test(p) && m.content) {
      try { items.push({ src: new URL(m.content, location.href).href, type: '', og: true }); } catch {}
    }
  }
  return { title: document.title, items };
}

function upsert(url, data) {
  const cur = state.items.get(url) || { url, status: 'probing' };
  for (const [k, v] of Object.entries(data)) if (v !== null && v !== undefined && v !== '') cur[k] = v;
  state.items.set(url, cur);
  scheduleRender();
  return cur;
}

// ---------- Enrichissement (durée, qualité, taille) ----------

const limit = makeLimiter(3);

async function enrich(item) {
  try {
    if (item.kind === 'hls') return await enrichHls(item);
    if (item.kind === 'dash') {
      upsert(item.url, { status: 'unsupported', note: 'Flux DASH (.mpd) — non pris en charge' });
      return;
    }
    const jobs = [];
    if (!item.duration || !item.height) {
      jobs.push(limit(() => probe(item.url)).then(m => { if (m) upsert(item.url, m); }));
    }
    // Lit les premiers octets : vrai format du fichier (+ taille au passage)
    jobs.push(sniff(item.url).then(r => upsert(item.url, { ext: r.ext, size: item.size || r.size })));
    await Promise.all(jobs);
    upsert(item.url, { status: 'ok' });
  } catch (e) {
    upsert(item.url, { status: 'error', note: 'Erreur : ' + e.message });
  }
}

async function enrichHls(item) {
  const pl = parseM3U8(await fetchText(item.url), item.url);
  if (!pl.master) return applyMedia(item.url, pl);

  state.items.delete(item.url);
  await Promise.all(pl.variants.map(async v => {
    upsert(v.url, {
      kind: 'hls', width: v.width, height: v.height, bandwidth: v.bandwidth, audioUrl: v.audioUrl
    });
    try {
      applyMedia(v.url, parseM3U8(await fetchText(v.url), v.url));
    } catch (e) {
      upsert(v.url, { status: 'error', note: 'Erreur : ' + e.message });
    }
  }));
}

function applyMedia(url, pl) {
  let status = 'ok', note = '';
  if (pl.encrypted) { status = 'unsupported'; note = `Flux chiffré (${pl.encrypted}) — non pris en charge`; }
  else if (!pl.ended) { status = 'unsupported'; note = 'Direct (live) — non téléchargeable'; }
  else if (pl.byterange) { status = 'unsupported'; note = 'Format BYTERANGE — non pris en charge'; }
  else if (state.items.get(url)?.audioUrl) note = 'Audio séparé : 2 fichiers (vidéo + audio)';
  upsert(url, { duration: pl.duration, status, note, fmp4: !!pl.map, info: status === 'ok' });
}

function probe(url) {
  return new Promise(resolve => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    let done = false;
    const fin = r => {
      if (done) return;
      done = true;
      clearTimeout(t);
      v.removeAttribute('src');
      v.load();
      resolve(r);
    };
    const t = setTimeout(() => fin(null), 8000);
    v.onloadedmetadata = () => fin({
      duration: Number.isFinite(v.duration) ? v.duration : null,
      width: v.videoWidth || null, height: v.videoHeight || null
    });
    v.onerror = () => fin(null);
    v.src = url;
  });
}

async function sniff(url) {
  const out = { ext: null, size: null };
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-511' }, credentials: 'include' });
    const m = (r.headers.get('content-range') || '').match(/\/(\d+)/);
    if (m) out.size = Number(m[1]);
    else if (r.status === 200 && r.headers.get('content-length')) out.size = Number(r.headers.get('content-length'));
    // Lecture d'un seul morceau, puis on coupe (au cas où le serveur ignore le Range)
    const reader = r.body.getReader();
    let buf = new Uint8Array(0);
    while (buf.length < 512) {
      const { value, done } = await reader.read();
      if (done) break;
      const nb = new Uint8Array(buf.length + value.length);
      nb.set(buf); nb.set(value, buf.length);
      buf = nb;
    }
    reader.cancel().catch(() => {});
    out.ext = sniffFormat(buf.slice(0, 512));
  } catch {}
  return out;
}

async function fetchText(url) {
  const r = await fetch(url, { credentials: 'include' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

function makeLimiter(n) {
  let active = 0;
  const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return fn => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}

// ---------- Affichage ----------

function scheduleRender() {
  if (state.raf) return;
  state.raf = requestAnimationFrame(() => { state.raf = 0; render(); });
}

function quality(it) {
  const h = it.width && it.height ? Math.min(it.width, it.height) : it.height;
  if (!h) return null;
  if (h >= 2160) return '4K';
  return h + 'p';
}

function fileExt(it) {
  if (it.ext) return it.ext; // format réel détecté dans le fichier
  try {
    const m = new URL(it.url).pathname.match(/\.([a-z0-9]{2,4})$/i);
    if (m && /^(mp4|webm|m4v|mov|mkv|ogv|avi|flv|3gp)$/i.test(m[1])) return m[1].toLowerCase();
  } catch {}
  const mime = (it.mime || '').toLowerCase();
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogv';
  if (mime.includes('quicktime')) return 'mov';
  return 'mp4';
}

function displayName(it) {
  try {
    const u = new URL(it.url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return last || u.hostname;
  } catch { return it.url; }
}

function canDownload(it) {
  return it.kind === 'file' || (it.kind === 'hls' && it.status === 'ok');
}

function sortKey(it) {
  return [canDownload(it) ? 0 : 1, -(Math.min(it.width || 1e9, it.height || 0) || 0), -(it.size || it.bandwidth || 0)];
}

function render() {
  $('loading').hidden = !state.loading;
  const items = [...state.items.values()].sort((a, b) => {
    const ka = sortKey(a), kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return 0;
  });
  $('count').textContent = items.length ? `${items.length} vidéo${items.length > 1 ? 's' : ''}` : '';
  $('list').replaceChildren(...items.map(card));
  $('empty').hidden = state.loading || items.length > 0;
  $('blobHint').hidden = !(state.blobSeen && !state.loading && !items.some(i => i.kind === 'hls'));
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

function card(it) {
  const q = quality(it);
  const dur = formatDuration(it.duration);
  let size = formatBytes(it.size);
  if (!size && it.kind === 'hls' && it.bandwidth && it.duration) {
    size = '≈ ' + formatBytes((it.bandwidth * it.duration) / 8);
  }
  const type = it.kind === 'file' ? fileExt(it).toUpperCase() : it.kind.toUpperCase();
  const ok = canDownload(it);

  const thumb = el('div', { class: 'thumb' },
    it.poster ? el('img', { src: it.poster, alt: '' }) : '▶',
    dur ? el('span', { class: 'dur' }, dur) : null
  );

  const badges = el('div', { class: 'badges' },
    q ? el('span', { class: 'badge q' + (/^(4K|1440p|2160p)$/.test(q) ? ' hd' : '') }, q) : null,
    el('span', { class: 'badge' }, type),
    size ? el('span', { class: 'badge' }, size) : null,
    it.status === 'probing' ? el('span', { class: 'spinner' }, 'analyse…') : null
  );

  const info = el('div', { class: 'info' },
    el('div', { class: 'name', title: it.url }, displayName(it)),
    badges,
    it.note ? el('div', { class: 'note' + (it.info ? ' info' : '') }, it.note) : null
  );

  const dlBtn = el('button', { class: 'dl', title: 'Télécharger' }, '⬇ Télécharger');
  if (!ok) dlBtn.disabled = true;
  dlBtn.addEventListener('click', () => download(it, dlBtn));

  const copyBtn = el('button', { class: 'copy', title: 'Copier le lien' }, 'Copier le lien');
  copyBtn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(it.url);
    copyBtn.textContent = 'Copié ✔';
  });

  return el('div', { class: 'card' + (ok ? '' : ' disabled') }, thumb, info,
    el('div', { class: 'actions' }, dlBtn, copyBtn));
}

// ---------- Téléchargement ----------

async function download(it, btn) {
  const q = quality(it);
  const base = sanitizeName(state.title) + (q ? ` [${q}]` : '');
  try {
    if (it.kind === 'file') {
      const settings = await getSettings();
      await chrome.downloads.download({
        url: it.url, filename: buildPath(settings, base, fileExt(it)),
        saveAs: settings.askWhere, conflictAction: 'uniquify'
      });
      btn.textContent = 'Lancé ✔';
    } else {
      const p = new URLSearchParams({ u: it.url, n: base });
      if (it.audioUrl) p.set('a', it.audioUrl);
      await chrome.tabs.create({ url: chrome.runtime.getURL('hls.html') + '?' + p });
    }
  } catch (e) {
    btn.textContent = 'Échec';
    btn.title = e.message;
  }
}
