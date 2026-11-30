// Fonctions partagées : détection du type de média, parsing HLS, formatage.

const SKIP_EXT = /\.(ts|m4s|m4a|aac|mp3|vtt|srt|key|jpe?g|png|gif|webp|js|css|json)$/i;
const VIDEO_EXT = /\.(mp4|webm|m4v|mov|mkv|ogv|avi|flv|3gp)$/i;

/** Retourne 'file' | 'hls' | 'dash' | null */
export function classify(url, contentType = '') {
  const ct = (contentType || '').toLowerCase();
  let path = '';
  try { path = new URL(url).pathname.toLowerCase(); } catch { path = url.toLowerCase(); }
  if (ct.includes('mpegurl') || path.endsWith('.m3u8')) return 'hls';
  if (ct.includes('dash+xml') || path.endsWith('.mpd')) return 'dash';
  if (SKIP_EXT.test(path) || ct.includes('mp2t') || ct.includes('iso.segment')) return null;
  if (ct.startsWith('video/') || VIDEO_EXT.test(path)) return 'file';
  return null;
}

export function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Parse une playlist HLS (maître ou média). */
export function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) throw new Error('playlist HLS invalide');
  const r = {
    master: false, variants: [], audioGroups: {}, segments: [],
    duration: 0, encrypted: null, ended: false, map: null, byterange: false
  };
  let pendingDur = null;
  let pendingVariant = null;
  for (const l of lines) {
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(l.slice(18));
      const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
      pendingVariant = {
        bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
        width: w || null, height: h || null,
        audio: a.AUDIO || null, codecs: a.CODECS || ''
      };
      r.master = true;
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        const g = a['GROUP-ID'];
        if (!r.audioGroups[g] || a.DEFAULT === 'YES') r.audioGroups[g] = new URL(a.URI, baseUrl).href;
      }
    } else if (l.startsWith('#EXTINF:')) {
      pendingDur = parseFloat(l.slice(8)) || 0;
    } else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.slice(11));
      if (a.METHOD && a.METHOD !== 'NONE') r.encrypted = a.METHOD;
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.slice(11));
      if (a.URI) r.map = new URL(a.URI, baseUrl).href;
      if (a.BYTERANGE) r.byterange = true;
    } else if (l.startsWith('#EXT-X-BYTERANGE')) {
      r.byterange = true;
    } else if (l.startsWith('#EXT-X-ENDLIST')) {
      r.ended = true;
    } else if (!l.startsWith('#')) {
      const u = new URL(l, baseUrl).href;
      if (pendingVariant) {
        r.variants.push({ ...pendingVariant, url: u });
        pendingVariant = null;
      } else if (pendingDur !== null) {
        r.segments.push({ url: u, duration: pendingDur });
        r.duration += pendingDur;
        pendingDur = null;
      }
    }
  }
  for (const v of r.variants) v.audioUrl = (v.audio && r.audioGroups[v.audio]) || null;
  return r;
}

export function formatBytes(n) {
  if (!n || n <= 0) return null;
  const u = ['o', 'Ko', 'Mo', 'Go'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1).replace('.', ',')} ${u[i]}`;
}

export function formatDuration(s) {
  if (!s || !Number.isFinite(s)) return null;
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = x => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

// ---------- Réglages ----------

export const DEFAULT_SETTINGS = {
  folder: 'VidGrab', askWhere: false, convertMp4: true,
  useCustom: false, customName: ''   // dossier choisi dans l'explorateur
};

// ---------- Dossier choisi (handle File System Access stocké dans IndexedDB) ----------

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('vidgrab', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export async function idbGet(key) {
  const db = await idb();
  return new Promise((res, rej) => {
    const r = db.transaction('kv').objectStore('kv').get(key);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export async function idbSet(key, value) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}

export async function getSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...(await chrome.storage.sync.get(DEFAULT_SETTINGS)) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Nettoie un chemin de sous-dossier ("Vidéos/Cours") : pas de "..", pas de chemin absolu. */
export function sanitizeFolder(f) {
  return (f || '')
    .replace(/\\/g, '/')
    .split('/')
    .map(p => p.trim())
    .filter(p => p && p !== '.' && p !== '..')
    .map(p => sanitizeName(p))
    .join('/');
}

/** Chemin relatif au dossier Téléchargements, ex. "VidGrab/Ma vidéo [1080p].mp4" */
export function buildPath(settings, name, ext) {
  const folder = sanitizeFolder(settings.folder);
  return (folder ? folder + '/' : '') + `${name}.${ext}`;
}

// ---------- Détection du vrai format (octets de début de fichier) ----------

export function sniffFormat(b) {
  const s = (from, len) => String.fromCharCode(...b.slice(from, from + len));
  if (b.length >= 12 && s(4, 4) === 'ftyp') {
    const brand = s(8, 4);
    if (brand === 'qt  ') return 'mov';
    if (brand.startsWith('3g')) return '3gp';
    if (brand.startsWith('M4A')) return 'm4a';
    return 'mp4';
  }
  if (b.length >= 8 && ['moov', 'mdat', 'free', 'wide', 'styp', 'moof'].includes(s(4, 4))) return 'mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return s(0, b.length).includes('webm') ? 'webm' : 'mkv';
  }
  if (s(0, 4) === 'OggS') return 'ogv';
  if (s(0, 3) === 'FLV') return 'flv';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'AVI ') return 'avi';
  if (b[0] === 0x47 && (b.length < 189 || b[188] === 0x47)) return 'ts';
  return null;
}

/** Nom tiré de l'URL, seulement s'il a l'air d'un vrai titre (pas "index", "master", un hash…). */
export function nameFromUrl(url) {
  let last = '';
  try {
    last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
  } catch { return ''; }
  const base = last.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_+]+/g, ' ').trim();
  if (base.length < 4) return '';
  if (/^(index|master|playlist|video|media|stream|chunk|manifest|file|download|play|source|default|output)\d*$/i.test(base)) return '';
  if (/^[a-f0-9-]{12,}$/i.test(base) || /^[A-Za-z0-9_-]{20,}$/.test(base) && !/[ -]/.test(base)) return '';
  if (!/[a-zà-ÿ]{3}/i.test(base)) return '';
  return base;
}

export function sanitizeName(s) {
  return (s || 'video')
    .replace(/[\\/:*?"<>|\u0000-\u001f~]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120) || 'video';
}
