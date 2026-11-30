// Service worker : écoute le trafic réseau de chaque onglet et repère les vidéos
// (fichiers MP4/WebM…, playlists HLS .m3u8, manifestes DASH .mpd).
import { classify } from './lib.js';

const tabs = new Map(); // tabId -> { url: info }

const ready = chrome.storage.session.get(null).then(all => {
  for (const [k, v] of Object.entries(all)) if (k.startsWith('tab_')) tabs.set(Number(k.slice(4)), v);
}).catch(() => {});

function stripRange(url) {
  try {
    const u = new URL(url);
    for (const p of ['range', 'rn', 'rbuf']) u.searchParams.delete(p);
    return u.href;
  } catch { return url; }
}

function persist(tabId) {
  chrome.storage.session.set({ ['tab_' + tabId]: tabs.get(tabId) || {} }).catch(() => {});
}

function badge(tabId) {
  const n = Object.values(tabs.get(tabId) || {}).filter(i => i.kind !== 'dash').length;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e5484d' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}

async function reset(tabId) {
  await ready;
  tabs.delete(tabId);
  chrome.storage.session.remove('tab_' + tabId).catch(() => {});
  badge(tabId);
}

// Nouvelle page dans l'onglet -> on repart de zéro
chrome.webRequest.onBeforeRequest.addListener(
  d => { if (d.tabId >= 0) reset(d.tabId); },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.webRequest.onHeadersReceived.addListener(
  d => { onHeaders(d); },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

async function onHeaders(d) {
  if (d.tabId < 0 || d.type === 'main_frame' || d.statusCode >= 400) return;
  if (!/^https?:/.test(d.url)) return;
  const h = {};
  for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || '';
  const kind = classify(d.url, h['content-type']);
  if (!kind) return;

  let size = null;
  const m = (h['content-range'] || '').match(/\/(\d+)/);
  if (m) size = Number(m[1]);
  else if (h['content-length']) size = Number(h['content-length']);
  if (kind === 'file' && size !== null && size < 200 * 1024) return; // pubs / previews minuscules

  await ready;
  const url = kind === 'file' ? stripRange(d.url) : d.url;
  const list = tabs.get(d.tabId) || {};
  if (list[url]) return;
  list[url] = { url, kind, size, mime: (h['content-type'] || '').split(';')[0], time: Date.now() };
  tabs.set(d.tabId, list);
  persist(d.tabId);
  badge(d.tabId);
}

chrome.tabs.onRemoved.addListener(tabId => {
  tabs.delete(tabId);
  chrome.storage.session.remove('tab_' + tabId).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg?.type === 'getMedia') {
    ready.then(() => send(Object.values(tabs.get(msg.tabId) || {})));
    return true;
  }
});
