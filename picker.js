import { idbSet } from './lib.js';

const msg = document.getElementById('msg');
const btn = document.getElementById('pick');

if (!('showDirectoryPicker' in window)) {
  btn.disabled = true;
  msg.className = 'err';
  msg.textContent = "Ce navigateur ne permet pas de choisir un dossier (sur Brave : active brave://flags/#file-system-access-api).";
}

btn.addEventListener('click', async () => {
  try {
    const dir = await window.showDirectoryPicker({ id: 'vidgrab', mode: 'readwrite', startIn: 'videos' });
    await idbSet('dirHandle', dir);
    await chrome.storage.sync.set({ useCustom: true, customName: dir.name });
    msg.className = 'ok';
    msg.textContent = `✔ Les vidéos seront enregistrées dans « ${dir.name} ». Cet onglet va se fermer.`;
    setTimeout(() => window.close(), 1800);
  } catch (e) {
    if (e.name === 'AbortError') return; // fenêtre fermée sans choisir
    msg.className = 'err';
    msg.textContent = 'Impossible : ' + e.message;
  }
});
