# RoadEye — Driver Threat Radar

A GPS map with a 150 m forward radar for drivers. Speed radars, laser traps, police,
checkpoints and hazards ahead of you, each with its own alert sound. Plain HTML/CSS/JS,
no build step, no backend.

Above the map there is a place search and a directions panel. Search is geocoded by
[OpenStreetMap Nominatim](https://nominatim.org/) (with Photon as a fallback) and routes
come from the public [OSRM](https://project-osrm.org/) demo server, so the app still needs
no API key or backend. Live traffic, traffic jams and alternate route choices are not
included.

## Run locally

```bash
python3 -m http.server 5180 --bind 127.0.0.1
# open http://127.0.0.1:5180/
```

GPS and the "Install app" prompt need a secure origin — `localhost` or HTTPS.

## Admin

Tap **⚙** → PIN **1234** (changeable in the panel). Pick a type, then tap the map to drop
a threat, or use your current position. Threats live in `localStorage` on the device, so
use **Export JSON** / **Import JSON** to move a set between devices or domains.

## Deploy on GitHub Pages

Everything uses relative paths, so it works from a repo root or a subpath.

1. Create a **public** repo on github.com (Pages on a free account needs a public repo).
2. Push this folder as the repo root:
   ```bash
   git remote add origin git@github.com:<you>/<repo>.git
   git push -u origin main
   ```
3. Repo → **Settings → Pages** → Source: **Deploy from a branch** → `main` / `/ (root)`.
4. Live at `https://<you>.github.io/<repo>/` within a minute or two.

## Updating the app

```bash
git add -A && git commit -m "..." && git push
```

Bump `CACHE` in `sw.js` (e.g. `roadeye-v2` → `roadeye-v3`) whenever you change the app
files, otherwise installed phones may keep serving the old cached version. Pages may take
a minute to serve the new commit.
