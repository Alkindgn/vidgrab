# VidGrab — Téléchargeur de vidéos (Chrome / Edge / Brave)

Extension de navigateur qui détecte les vidéos de la page ouverte et les affiche dans un popup :
**miniature, durée, qualité (720p, 1080p, 4K…), format et taille**, avec un bouton **Télécharger**.

## Installation (2 min)

1. Dézippe le dossier `vidgrab` où tu veux (ne le supprime pas ensuite).
2. Ouvre `chrome://extensions` (ou `edge://extensions`).
3. Active le **Mode développeur** (en haut à droite).
4. Clique sur **Charger l'extension non empaquetée** et sélectionne le dossier `vidgrab`.
5. Épingle l'icône ▼ dans la barre d'outils.

## Utilisation

1. Va sur une page avec une vidéo et **lance la lecture** (beaucoup de sites ne chargent la vidéo qu'au clic sur Play).
2. Le badge rouge sur l'icône indique le nombre de vidéos détectées.
3. Clique sur l'icône : la liste s'affiche, triée de la meilleure qualité à la plus basse.
4. **⬇ Télécharger** :
   - fichier direct (MP4, WebM…) : téléchargement immédiat ;
   - flux HLS (`.m3u8`) : un onglet s'ouvre avec une barre de progression, qui assemble les segments puis enregistre le fichier. Garde-le ouvert jusqu'à la fin.

> Si la page était déjà ouverte avant l'installation, **recharge-la** : la détection réseau ne voit que ce qui se charge après.

## Comment ça détecte

- **Balises `<video>`** de la page et des iframes (durée et résolution lues directement).
- **Trafic réseau** de l'onglet : réponses `video/*`, playlists HLS `.m3u8`, manifestes DASH `.mpd`.
- **Balises `og:video`**.
- Pour les fichiers sans métadonnées, l'extension lit l'en-tête de la vidéo (durée et résolution) et demande la taille au serveur.
- Pour le HLS, elle lit la playlist maître : chaque qualité disponible apparaît comme une ligne séparée.

## Fichiers obtenus

| Source | Fichier |
|---|---|
| MP4 / WebM direct | `.mp4` / `.webm`, lisible partout |
| HLS classique | `.ts`, lisible avec VLC, mpv ou PotPlayer |
| HLS fMP4 | `.mp4` |
| HLS avec audio séparé | 2 fichiers : vidéo + `(audio)` |

Commandes ffmpeg utiles :

```bash
# .ts -> .mp4 (sans réencodage, instantané)
ffmpeg -i "video.ts" -c copy "video.mp4"

# fusionner vidéo + audio séparés
ffmpeg -i "video.ts" -i "video (audio).ts" -map 0:v -map 1:a -c copy "video.mp4"
```

## Limites

- **Pas de contournement des DRM** : Netflix, Disney+, Prime Video, Canal+, etc. ne sont pas téléchargeables, ni les flux HLS chiffrés.
- **Directs (live)** : listés mais non téléchargeables.
- **DASH (`.mpd`)** : listé, non pris en charge.
- **YouTube** : les flux sont découpés (vidéo et audio séparés, segmentés). Utilise plutôt `yt-dlp` pour YouTube.
- Les flux HLS sont assemblés en mémoire : pour une vidéo de plusieurs Go, prévois la RAM qui va avec.

Ne télécharge que des contenus que tu as le droit de conserver, et respecte les conditions d'utilisation des sites.

## Structure

```
manifest.json   Déclaration de l'extension (Manifest V3)
background.js   Écoute réseau par onglet + badge
popup.html/css/js  Interface : liste, analyse, téléchargement
hls.html / hls.js  Téléchargeur HLS avec progression
lib.js          Parsing m3u8, détection du type, formatage
icons/          Icônes
```
