import {
  classify, parseM3U8, formatBytes, formatDuration, sanitizeName,
  getSettings, buildPath, sniffFormat, nameFromUrl
} from './lib.js';

const $ = id => document.getElementById(id);
const state = {
  tab: null, pageTitle: 'video', items: new Map(), blobSeen: false, loading: true, raf: 0,
  ld: [], singleName: '', renderPending: false
};

$('refresh').addEventListener('click', collect);
for (const id of ['reload', 'reload2']) {
  $(id).addEventListener('click', async e => {
    e.preventDefault();
    await chrome.tabs.reload(state.tab.id);
    window.close();
  });
}
setupSettings();
startJobs();
init();

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab;
  state.pageTitle = cleanTitle(tab?.title) || 'video';
  await collect();
}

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

  // Dossier choisi dans l'explorateur (la fenêtre de choix s'ouvre dans un onglet :
  // un popup se ferme dès qu'une fenêtre système apparaît)
  const openPicker = () => chrome.tabs.create({ url: chrome.runtime.getURL('picker.html') });
  $('pickBtn').addEventListener('click', openPicker);
  $('pickBtn2').addEventListener('click', openPicker);
  $('resetFolder').addEventListener('click', () => chrome.storage.sync.set({ useCustom: false }));
  const showFolder = st => {
    $('customBox').hidden = !st.useCustom;
    $('dlBox').hidden = st.useCustom;
    $('pickBtn').hidden = st.useCustom;
    $('askWhereRow').hidden = st.useCustom;
    $('customName').textContent = st.customName || 'Dossier choisi';
    $('settingsBtn').title = 'Réglages · enregistrement dans ' +
      (st.useCustom ? `« ${st.customName} »` : 'Téléchargements' + (st.folder ? ' / ' + st.folder : ''));
  };
  showFolder(s);
  chrome.storage.onChanged.addListener(async (_c, area) => {
    if (area === 'sync') showFolder(await getSettings());
  });
}

// ---------- Collecte ----------

function cleanTitle(t) {
  return (t || '')
    .replace(/^\(\d+\)\s*/, '')                       // "(3) Titre" (notifications)
    .replace(/\s+[|\-–—·]\s+[^|\-–—·]{1,40}$/, '')    // " - NomDuSite"
    .replace(/\s+/g, ' ')
    .trim();
}

async function collect() {
  state.items.clear();
  state.blobSeen = false;
  state.loading = true;
  state.ld = [];
  state.singleName = '';
  render();
  const tabId = state.tab.id;

  const [domRes, net] = await Promise.all([
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanDom }).catch(() => []),
    chrome.runtime.sendMessage({ type: 'getMedia', tabId }).catch(() => [])
  ]);

  const videoNames = [];
  let videoCount = 0;
  for (const fr of domRes || []) {
    const r = fr?.result;
    if (!r) continue;
    if (fr.frameId === 0 && r.pageTitle) state.pageTitle = cleanTitle(r.pageTitle) || state.pageTitle;
    state.ld.push(...r.ld);
    videoCount += r.videoCount;
    videoNames.push(...r.videoNames);
  }
  // Une seule vidéo sur la page : son titre sert aussi pour les flux détectés sur le réseau
  if (videoCount === 1 && videoNames[0]) state.singleName = videoNames[0];

  for (const fr of domRes || []) {
    for (const it of fr?.result?.items || []) {
      if (it.src.startsWith('blob:')) { state.blobSeen = true; continue; }
      if (!/^https?:/.test(it.src)) continue;
      const kind = classify(it.src, it.type);
      if (!kind && it.og) continue;
      upsert(it.src, {
        kind: kind || 'file', duration: it.duration, width: it.width, height: it.height,
        poster: it.poster, mime: it.type, name: it.name
      });
    }
  }
  for (const n of net || []) upsert(n.url, { kind: n.kind, size: n.size, mime: n.mime });

  state.loading = false;
  render();

  await Promise.all([...state.items.values()].map(enrich));

  const audioUrls = new Set([...state.items.values()].map(i => i.audioUrl).filter(Boolean));
  for (const u of audioUrls) state.items.delete(u);
  render();
}

/** Nom proposé pour une vidéo, du plus fiable au moins fiable. */
function bestName(it) {
  if (it.customName) return it.customName;
  const ld = state.ld.find(l => l.urls.includes(it.url) || (it.master && l.urls.includes(it.master)));
  return ld?.name
    || it.name
    || state.singleName
    || (it.kind === 'file' ? nameFromUrl(it.url) : '')
    || state.pageTitle
    || 'video';
}

// Exécutée DANS la page (et dans chaque iframe)
function scanDom() {
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const ok = s => s.length >= 3 && s.length <= 150 && !/^(lecteur|player|video player|vidéo|video)$/i.test(s);

  // Données structurées schema.org (beaucoup de sites les fournissent)
  const ld = [];
  const walk = o => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(walk);
    const types = [].concat(o['@type'] || []);
    if (types.includes('VideoObject') && o.name) {
      ld.push({ name: clean(o.name), urls: [o.contentUrl, o.embedUrl].filter(x => typeof x === 'string') });
    }
    for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k]);
  };
  for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { walk(JSON.parse(sc.textContent)); } catch {}
  }

  const meta = n => clean(document.querySelector(`meta[property="${n}"], meta[name="${n}"]`)?.content);
  const h1 = clean(document.querySelector('h1')?.textContent);
  const pageTitle = (ld.length === 1 && ld[0].name) || meta('og:title') || meta('twitter:title')
    || (ok(h1) ? h1 : '') || document.title;

  // Titre placé à côté du lecteur (attribut, légende, titre du bloc parent…)
  const nearTitle = v => {
    for (const a of ['title', 'aria-label', 'data-title', 'data-name']) {
      const t = clean(v.getAttribute(a));
      if (ok(t)) return t;
    }
    let el = v;
    for (let i = 0; i < 6; i++) {
      el = el.parentElement;
      if (!el || el === document.body) break;
      for (const a of ['data-title', 'data-video-title', 'aria-label']) {
        const t = clean(el.getAttribute(a));
        if (ok(t)) return t;
      }
      const h = el.querySelector('figcaption, [itemprop="name"], h1, h2, h3, [class*="title" i]');
      if (h) {
        const t = clean(h.getAttribute('content') || h.textContent);
        if (ok(t)) return t;
      }
    }
    return '';
  };

  const items = [];
  const videoNames = [];
  const videos = [...document.querySelectorAll('video')];
  for (const v of videos) {
    const name = nearTitle(v);
    videoNames.push(name);
    const cur = v.currentSrc || v.src || '';
    const meta2 = {
      duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null,
      width: v.videoWidth || null, height: v.videoHeight || null, poster: v.poster || null
    };
    const srcs = new Map();
    if (cur) srcs.set(cur, '');
    for (const s of v.querySelectorAll('source')) if (s.src) srcs.set(s.src, s.type || '');
    for (const [src, type] of srcs) {
      items.push(src === cur ? { src, type, name, ...meta2 } : { src, type, name, poster: meta2.poster });
    }
  }
  for (const m of document.querySelectorAll('meta[property^="og:video"]')) {
    const p = m.getAttribute('property');
    if (/^og:video(:url|:secure_url)?$/.test(p) && m.content) {
      try { items.push({ src: new URL(m.content, location.href).href, type: '', og: true, name: meta('og:title') }); } catch {}
    }
  }
  return { pageTitle, ld, items, videoNames, videoCount: videos.length };
}

function upsert(url, data) {
  const cur = state.items.get(url) || { url, status: 'probing' };
  for (const [k, v] of Object.entries(data)) if (v !== null && v !== undefined && v !== '') cur[k] = v;
  state.items.set(url, cur);
  scheduleRender();
  return cur;
}

// ---------- Enrichissement (durée, qualité, taille, format) ----------

const limit = makeLimiter(3);

async function enrich(item) {
  try {
    if (item.kind === 'hls') return await enrichHls(item);
    if (item.kind === 'dash') {
      upsert(item.url, { status: 'unsupported', note: 'Flux DASH (.mpd) : non pris en charge' });
      return;
    }
    const jobs = [];
    if (!item.duration || !item.height) {
      jobs.push(limit(() => probe(item.url)).then(m => { if (m) upsert(item.url, m); }));
    }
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
      kind: 'hls', width: v.width, height: v.height, bandwidth: v.bandwidth,
      audioUrl: v.audioUrl, master: item.url, name: item.name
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
  if (pl.encrypted) { status = 'unsupported'; note = `Flux chiffré (${pl.encrypted}) : non pris en charge`; }
  else if (!pl.ended) { status = 'unsupported'; note = 'Direct (live) : non téléchargeable'; }
  else if (pl.byterange) { status = 'unsupported'; note = 'Format BYTERANGE : non pris en charge'; }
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

// ---------- Affichage de la liste ----------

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
  if (it.ext) return it.ext;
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

function canDownload(it) {
  return it.kind === 'file' || (it.kind === 'hls' && it.status === 'ok');
}

function sortKey(it) {
  return [canDownload(it) ? 0 : 1, -(Math.min(it.width || 1e9, it.height || 0) || 0), -(it.size || it.bandwidth || 0)];
}

function render() {
  // Ne pas reconstruire la liste pendant qu'on renomme une vidéo (perte du focus)
  if (document.activeElement?.classList?.contains('name-input')) {
    state.renderPending = true;
    return;
  }
  state.renderPending = false;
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

  // Nom modifiable : c'est le nom du fichier enregistré
  const nameInput = el('input', {
    class: 'name-input', type: 'text', spellcheck: 'false',
    title: 'Nom du fichier (modifiable)\n' + it.url
  });
  nameInput.value = bestName(it);
  nameInput.addEventListener('input', () => { it.customName = nameInput.value; });
  nameInput.addEventListener('blur', () => { if (state.renderPending) setTimeout(render, 0); });
  nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') nameInput.blur(); });

  const badges = el('div', { class: 'badges' },
    q ? el('span', { class: 'badge q' + (/^(4K|1440p)$/.test(q) ? ' hd' : '') }, q) : null,
    el('span', { class: 'badge' }, type),
    size ? el('span', { class: 'badge' }, size) : null,
    it.status === 'probing' ? el('span', { class: 'spinner' }, 'analyse…') : null
  );

  const info = el('div', { class: 'info' },
    nameInput,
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
  const base = sanitizeName(bestName(it)) + (q ? ` [${q}]` : '');
  try {
    const settings = await getSettings();
    if (it.kind === 'file' && settings.useCustom) {
      // Dossier choisi : écriture directe par la page de téléchargement (en arrière-plan)
      const p = new URLSearchParams({ k: 'file', u: it.url, n: base, x: fileExt(it) });
      await chrome.tabs.create({ url: chrome.runtime.getURL('download.html') + '?' + p, active: false });
      btn.textContent = 'Lancé ✔';
      setTimeout(refreshJobs, 300);
    } else if (it.kind === 'file') {
      const ext = fileExt(it);
      const id = await chrome.downloads.download({
        url: it.url, filename: buildPath(settings, base, ext),
        saveAs: settings.askWhere, conflictAction: 'uniquify'
      });
      await chrome.storage.session.set({
        ['job_dl_' + id]: { type: 'dl', downloadId: id, name: `${base}.${ext}`, started: Date.now() }
      });
      btn.textContent = 'Lancé ✔';
      refreshJobs();
    } else {
      const p = new URLSearchParams({ k: 'hls', u: it.url, n: base });
      if (it.audioUrl) p.set('a', it.audioUrl);
      // Onglet ouvert en arrière-plan : la progression s'affiche ici, dans le popup
      await chrome.tabs.create({ url: chrome.runtime.getURL('download.html') + '?' + p, active: false });
      btn.textContent = 'Lancé ✔';
      setTimeout(refreshJobs, 300);
    }
  } catch (e) {
    btn.textContent = 'Échec';
    btn.title = e.message;
  }
}

// ---------- Téléchargements en cours (barres de progression) ----------

const speedMemo = new Map(); // clé -> { bytes, t, speed }

function startJobs() {
  refreshJobs();
  setInterval(refreshJobs, 500);
  $('clearJobs').addEventListener('click', async () => {
    const all = await chrome.storage.session.get(null);
    const done = Object.entries(all)
      .filter(([k, j]) => k.startsWith('job_') && j.final)
      .map(([k]) => k);
    await chrome.storage.session.remove(done);
    refreshJobs();
  });
}

async function refreshJobs() {
  const all = await chrome.storage.session.get(null).catch(() => ({}));
  const jobs = Object.entries(all).filter(([k]) => k.startsWith('job_'));
  const rows = [];

  for (const [key, j] of jobs.sort((a, b) => (b[1].started || 0) - (a[1].started || 0))) {
    let v = { ...j };
    if (j.type === 'dl') {
      const [d] = await chrome.downloads.search({ id: j.downloadId }).catch(() => []);
      if (!d) { chrome.storage.session.remove(key); continue; }
      v.received = d.bytesReceived;
      v.total = d.totalBytes > 0 ? d.totalBytes : null;
      v.percent = v.total ? (d.bytesReceived / v.total) * 100 : null;
      v.state = d.state === 'complete' ? 'done' : d.state === 'interrupted' ? (d.error === 'USER_CANCELED' ? 'canceled' : 'error') : 'running';
      v.label = v.state === 'error' ? 'Erreur : ' + (d.error || 'interrompu') : '';
      if (d.paused) v.label = 'En pause';
      if (v.state !== 'running' && !j.final) chrome.storage.session.set({ [key]: { ...j, final: true } });
      v.final = v.state !== 'running';
    }
    if (j.type === 'hls' && !j.final && j.tabId != null) {
      const alive = await chrome.tabs.get(j.tabId).then(() => true, () => false);
      if (!alive) {
        v = { ...j, state: 'error', final: true, label: "Onglet de téléchargement fermé" };
        chrome.storage.session.set({ [key]: v });
      }
    }
    // Vitesse (moyenne glissante)
    let speed = null;
    if (v.state === 'running' && v.received) {
      const now = Date.now();
      const prev = speedMemo.get(key);
      if (prev && now > prev.t) {
        const inst = ((v.received - prev.bytes) / (now - prev.t)) * 1000;
        speed = prev.speed == null ? inst : prev.speed * 0.7 + inst * 0.3;
      }
      speedMemo.set(key, { bytes: v.received, t: now, speed });
    }
    rows.push(jobRow(key, v, speed));
  }

  $('jobs').hidden = rows.length === 0;
  $('jobList').replaceChildren(...rows);
  $('clearJobs').hidden = !jobs.some(([, j]) => j.final);
}

function jobRow(key, j, speed) {
  const pct = j.percent != null ? Math.max(0, Math.min(100, j.percent)) : null;
  const stateTxt = {
    done: 'Terminé ✔' + (j.folder ? ` · dans « ${j.folder} »` : ''), error: j.label || 'Erreur', canceled: 'Annulé'
  }[j.state];

  const parts = [];
  if (stateTxt) parts.push(stateTxt);
  else {
    if (j.label) parts.push(j.label);
    if (pct != null) parts.push(Math.floor(pct) + ' %');
    if (j.received) parts.push(formatBytes(j.received) + (j.total ? ' / ' + formatBytes(j.total) : ''));
    if (speed && speed > 0) parts.push(formatBytes(speed) + '/s');
  }

  const fill = el('div', { class: 'jfill' });
  fill.style.width = (j.state === 'done' ? 100 : pct ?? 0) + '%';
  const bar = el('div', { class: 'jbar' + (pct == null && j.state === 'running' ? ' indeterminate' : '') + ' ' + (j.state || '') }, fill);

  const actions = el('div', { class: 'jactions' });
  if (j.state === 'running') {
    const cancel = el('button', { class: 'jbtn', title: 'Annuler' }, '✕');
    cancel.addEventListener('click', async () => {
      if (j.type === 'dl') chrome.downloads.cancel(j.downloadId);
      else await chrome.storage.session.set({ [key]: { ...j, cancel: true } });
    });
    actions.append(cancel);
  }
  if (j.state === 'done' && j.downloadId != null) {
    const show = el('button', { class: 'jbtn', title: 'Afficher dans le dossier' }, '📂');
    show.addEventListener('click', () => chrome.downloads.show(j.downloadId));
    actions.append(show);
  }

  return el('div', { class: 'job' },
    el('div', { class: 'jtop' },
      el('span', { class: 'jname', title: j.name }, j.name),
      actions),
    bar,
    el('div', { class: 'jinfo ' + (j.state || '') }, parts.join(' · '))
  );
}
