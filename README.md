# RoadEye — Driver Threat Radar

A GPS map with a 150 m forward radar for drivers. Speed radars, laser traps, police,
checkpoints and hazards ahead of you, each with its own alert sound. Plain HTML/CSS/JS,
no build step, and no backend unless you switch on cloud sync (see below).

Above the map there is a place search and a directions panel. Search is geocoded by
[OpenStreetMap Nominatim](https://nominatim.org/) (with Photon as a fallback) and routes
come from the public [OSRM](https://project-osrm.org/) demo server, so the app still needs
no API key or backend. Live traffic, traffic jams and alternate route choices are not
included.

## Accounts and the shared threat map (optional)

Out of the box every device keeps its own threats. To give the app real users — one
shared threat map that every signed-in driver sees, plus per-user settings — connect a
free [Supabase](https://supabase.com) project. It is a browser-only integration: no
server, no build step, GitHub Pages keeps working.

1. Create a project at supabase.com (free plan).
2. **SQL Editor → New query**: paste `supabase/schema.sql` and press **Run**.
3. **Project Settings → API**: copy the **Project URL** and the **anon public** key into
   `config.js`.
4. **Authentication → URL Configuration**: Site URL `https://alexk09-dev.github.io/roadeye/`,
   the same value under Redirect URLs, and `http://localhost:5180/` for local testing.
   This is what makes the confirmation / magic / reset links come back to the app.
5. Reload, tap **👤**, then **Create account**. The first account becomes the **map
   owner** — only it can add, edit or delete threats on the shared map. Later accounts
   are drivers: they read the shared map and keep their own alert settings.

What is stored where (`supabase/schema.sql`):

| Table | Who can read | Who can write |
| --- | --- | --- |
| `threats` | any signed-in user | map owner only (row level security) |
| `user_settings` | own row only | own row only |
| `profiles` | own row only | the signup trigger |

`localStorage` stays as an offline cache: the radar works with no signal, and threats
added while signed out are uploaded the next time the owner signs in. Signing out never
deletes the device copy. The anon key is public by design and safe to commit; never put
the `service_role` key in `config.js`.

To make somebody else a map owner:

```sql
update public.profiles set is_admin = true
where id = (select id from auth.users where email = 'them@example.com');
```

## Run locally

```bash
python3 -m http.server 5180 --bind 127.0.0.1
# open http://127.0.0.1:5180/
```

GPS and the "Install app" prompt need a secure origin — `localhost` or HTTPS.

## Admin

Tap **⚙** → PIN **1234** (changeable in the panel). Pick a type, then tap the map to drop
a threat, or use your current position. Threats live in `localStorage` on the device and,
when you are signed in as the map owner, are also saved to the shared map. Without an
account use **Export JSON** / **Import JSON** to move a set between devices.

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
