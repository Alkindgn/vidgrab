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
   - flux HLS (`.m3u8`) : un onglet de travail s'ouvre en arrière-plan, assemble les segments puis enregistre le fichier. Laisse-le ouvert jusqu'à la fin ; la progression s'affiche dans le popup.

> Si la page était déjà ouverte avant l'installation, **recharge-la** : la détection réseau ne voit que ce qui se charge après.

## Nom des fichiers

Chaque vidéo reçoit un vrai titre, cherché dans cet ordre :
1. les données structurées de la page (schema.org `VideoObject`) ;
2. le titre placé à côté du lecteur (attribut, légende, titre du bloc) ;
3. le titre de la vidéo s'il n'y en a qu'une sur la page ;
4. le nom du fichier dans l'URL, s'il est lisible (pas `index`, `master`, un identifiant…) ;
5. le titre de la page, sans le nom du site.

**Le nom est modifiable** : clique dessus dans la liste, tape le nom voulu, puis Télécharger. La qualité est ajoutée automatiquement, par exemple `Mon tuto [1080p].mp4`.

## Progression des téléchargements

En haut du popup, la section **Téléchargements** affiche une barre de progression pour chaque vidéo en cours, avec le pourcentage, les Mo reçus et la vitesse. Les flux HLS y apparaissent aussi : leur onglet de travail s'ouvre en arrière-plan. Boutons : ✕ pour annuler, 📂 pour afficher le fichier une fois terminé, et « Effacer les terminés ».

## Réglages (⚙ dans le popup)

| Réglage | Effet |
|---|---|
| **📁 Choisir un autre dossier sur le PC…** | Ouvre l'explorateur de fichiers : choisis **n'importe quel dossier ou disque** (ex. `D:\Vidéos`). Toutes les vidéos y sont enregistrées directement. ✕ pour revenir à Téléchargements. |
| **Dossier dans Téléchargements** | Utilisé si aucun dossier n'est choisi : sous-dossier de *Téléchargements* (défaut `VidGrab`, sous-dossiers possibles : `Vidéos/Cours`). |
| **Choisir l'emplacement à chaque téléchargement** | Mode Téléchargements uniquement : ouvre « Enregistrer sous » à chaque fois. |
| **Convertir les flux HLS en MP4** | Activé par défaut. Désactivé = fichier `.ts` brut. |

### Dossier choisi : bon à savoir
- Le choix se fait dans un petit onglet, car le popup se ferme dès qu'une fenêtre système s'ouvre.
- Après un redémarrage du navigateur, Chrome peut redemander l'autorisation : l'onglet VidGrab s'affiche avec un bouton **Autoriser**. Dans la fenêtre de Chrome, choisis « Autoriser à chaque visite » pour ne plus avoir la question.
- Les fichiers sont écrits au fil de l'eau : une grosse vidéo ne remplit pas la mémoire.
- Si un fichier du même nom existe, `(1)`, `(2)`… est ajouté. Rien n'est écrasé.
- Chrome refuse certains dossiers système (racine `C:\`, `Windows`, `Program Files`). Prends un sous-dossier.
- Brave désactive cette fonction par défaut : active `brave://flags/#file-system-access-api`.

## Comment ça détecte

- **Balises `<video>`** de la page et des iframes (durée et résolution lues directement).
- **Trafic réseau** de l'onglet : réponses `video/*`, playlists HLS `.m3u8`, manifestes DASH `.mpd`.
- **Balises `og:video`**.
- Pour les fichiers sans métadonnées, l'extension lit l'en-tête de la vidéo (durée et résolution) et demande la taille au serveur.
- **Format réel** : l'extension lit les premiers octets du fichier (signature) pour savoir si c'est vraiment du MP4, WebM, MKV, MOV, FLV, AVI, OGV ou TS. L'extension enregistrée est donc la bonne, même si l'URL ne dit rien (`/stream?id=123`) ou ment.
- Pour le HLS, elle lit la playlist maître : chaque qualité disponible apparaît comme une ligne séparée.

## Fichiers obtenus

| Source | Fichier |
|---|---|
| Fichier direct | Extension détectée dans le fichier : `.mp4`, `.webm`, `.mkv`, `.mov`… |
| HLS classique (segments `.ts`) | **`.mp4`** : converti dans le navigateur sans réencodage, donc sans perte de qualité (`.ts` si la conversion est désactivée ou échoue) |
| HLS fMP4 | `.mp4` |
| HLS avec audio séparé | 2 fichiers : vidéo `.mp4` + `(audio).m4a` |

Commandes ffmpeg utiles :

```bash
# fusionner vidéo + audio séparés en un seul fichier
ffmpeg -i "video.mp4" -i "video (audio).m4a" -map 0:v -map 1:a -c copy "video complète.mp4"

# .ts -> .mp4 (si tu as désactivé la conversion)
ffmpeg -i "video.ts" -c copy "video.mp4"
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
download.html/js  Téléchargeur (HLS + écriture dans le dossier choisi)
picker.html/js  Choix du dossier d'enregistrement
lib.js          Parsing m3u8, détection du format, réglages, formatage
vendor/         mux.js 7.1.1 (Apache-2.0) : conversion TS -> MP4
icons/          Icônes
```
