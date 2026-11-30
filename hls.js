// Télécharge un flux HLS non chiffré : récupère tous les segments et les assemble en un fichier.
import { parseM3U8, formatBytes, getSettings, buildPath } from './lib.js';

const p = new URLSearchParams(location.search);
const videoUrl = p.get('u');
const audioUrl = p.get('a');
const base = p.get('n') || 'video';

const $ = id => document.getElementById(id);
const ac = new AbortController();
let busy = true;

$('name').textContent = base;
document.title = 'VidGrab — ' + base;
$('cancel').addEventListener('click', () => ac.abort());
window.addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });

main();

let settings;

async function main() {
  try {
    settings = await getSettings();
    const tasks = [{ url: videoUrl, label: 'Vidéo', suffix: '', audio: false }];
    if (audioUrl) tasks.push({ url: audioUrl, label: 'Audio', suffix: ' (audio)', audio: true });
    for (const t of tasks) await grab(t);
    setStatus(tasks.length > 1
      ? 'Terminé ✔ (vidéo et audio enregistrés séparément)'
      : 'Terminé ✔', 'ok');
    $('keep').textContent = 'Tu peux fermer cet onglet.';
  } catch (e) {
    setStatus(ac.signal.aborted ? 'Annulé.' : 'Erreur : ' + e.message, 'err');
    $('keep').hidden = true;
  } finally {
    busy = false;
    $('cancel').hidden = true;
  }
}

async function grab(t) {
  setStatus(`${t.label} : lecture de la playlist…`);
  let url = t.url;
  let pl = parseM3U8(await fetchText(url), url);
  if (pl.master) {
    const best = [...pl.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    if (!best) throw new Error('aucune variante trouvée');
    url = best.url;
    pl = parseM3U8(await fetchText(url), url);
  }
  if (pl.encrypted) throw new Error('flux chiffré, non pris en charge');
  if (!pl.ended) throw new Error('flux en direct, non pris en charge');
  if (pl.byterange) throw new Error('format BYTERANGE non pris en charge');
  if (!pl.segments.length) throw new Error('aucun segment dans la playlist');

  const urls = [...(pl.map ? [pl.map] : []), ...pl.segments.map(s => s.url)];
  const parts = new Array(urls.length);
  let done = 0, bytes = 0;
  const update = () => {
    $('fill').style.width = (done / urls.length * 100).toFixed(1) + '%';
    setStatus(`${t.label} : ${Math.floor(done / urls.length * 100)} %`);
    $('detail').textContent = `${done} / ${urls.length} segments · ${formatBytes(bytes) || '0 o'}`;
  };
  update();

  await pool(urls.map((u, i) => async () => {
    const buf = await fetchBuf(u);
    parts[i] = buf;
    done++;
    bytes += buf.byteLength;
    update();
  }), 6);

  let ext = extFor(pl, t.audio);
  let data = parts;
  let mime = pl.map ? (t.audio ? 'audio/mp4' : 'video/mp4') : (ext === 'aac' ? 'audio/aac' : 'video/mp2t');

  // Segments MPEG-TS -> vrai fichier MP4 (H.264/AAC), sans réencodage
  if (ext === 'ts' && settings.convertMp4) {
    setStatus(`${t.label} : conversion en ${t.audio ? 'M4A' : 'MP4'}…`);
    await new Promise(r => setTimeout(r, 30)); // laisse l'interface se rafraîchir
    try {
      data = transmux(parts);
      ext = t.audio ? 'm4a' : 'mp4';
      mime = t.audio ? 'audio/mp4' : 'video/mp4';
    } catch (e) {
      console.warn('Conversion MP4 impossible, enregistrement en .ts', e);
      $('detail').textContent += ' · conversion MP4 impossible, fichier gardé en .ts';
    }
  }

  const blobUrl = URL.createObjectURL(new Blob(data, { type: mime }));
  setStatus(`${t.label} : enregistrement du fichier…`);
  const id = await chrome.downloads.download({
    url: blobUrl, filename: buildPath(settings, base + t.suffix, ext),
    saveAs: settings.askWhere, conflictAction: 'uniquify'
  });
  const result = await waitDownload(id);
  URL.revokeObjectURL(blobUrl);
  if (result !== 'complete') throw new Error("l'enregistrement du fichier a été interrompu");
}

/** Remuxe des segments MPEG-TS en un MP4 fragmenté avec mux.js (aucune perte de qualité). */
function transmux(parts) {
  const Transmuxer = window.muxjs?.mp4?.Transmuxer;
  if (!Transmuxer) throw new Error('mux.js non chargé');
  const tm = new Transmuxer();
  let init = null;
  const out = [];
  tm.on('data', seg => {
    if (!init) init = seg.initSegment;
    out.push(seg.data);
  });
  for (const p of parts) {
    tm.push(new Uint8Array(p));
    tm.flush();
  }
  if (!init || !out.length) throw new Error('aucune piste convertible');
  return [init, ...out];
}

function extFor(pl, audio) {
  if (pl.map) return audio ? 'm4a' : 'mp4';
  let e = '';
  try { e = (new URL(pl.segments[0].url).pathname.match(/\.([a-z0-9]+)$/i) || [])[1] || ''; } catch {}
  e = e.toLowerCase();
  if (audio && (e === 'aac' || e === 'mp3')) return e;
  return 'ts';
}

async function pool(tasks, n) {
  let i = 0;
  const worker = async () => {
    while (i < tasks.length) {
      const task = tasks[i++];
      try { await task(); } catch (e) { ac.abort(); throw e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
}

async function fetchText(url) {
  const r = await fetch(url, { credentials: 'include', signal: ac.signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

async function fetchBuf(u) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(u, { credentials: 'include', signal: ac.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.arrayBuffer();
    } catch (e) {
      if (ac.signal.aborted || attempt >= 3) throw e;
      await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
    }
  }
}

function waitDownload(id) {
  return new Promise(resolve => {
    const l = d => {
      if (d.id === id && d.state && (d.state.current === 'complete' || d.state.current === 'interrupted')) {
        chrome.downloads.onChanged.removeListener(l);
        resolve(d.state.current);
      }
    };
    chrome.downloads.onChanged.addListener(l);
  });
}

function setStatus(text, cls = '') {
  $('status').textContent = text;
  $('status').className = cls;
}
