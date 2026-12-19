# Courtyard multiplayer server

Deploy this folder to Render as a Blueprint (`render.yaml`). Set `SUPABASE_URL` and `SUPABASE_KEY` (publishable or anon key). The game connects to `wss://<your-service>.onrender.com/ws`. See `MULTIPLAYER.md` in the Unity project for the full setup.

The server runs the server list and every server (world) in memory: players sign in, browse the list, create or join servers (with optional passwords and unlisted codes), and return to the list when they leave.

- `npm test` runs local checks of the server list, servers, relay, online friends and parties, with guests and a stand-in for Supabase.
- `ALLOW_GUESTS=1 npm start` runs a local server without Supabase. Never enable it on Render.
- Guest play uses Supabase anonymous sign-in (turn on **Allow anonymous sign-ins** in Supabase). Tokens whose user has `is_anonymous` are guests (`guest.js`): they can list, join and play and join parties in the same server, but can't create servers, use friends or block. `lobby`, `welcome` and entities carry `guest: true`. `GUEST_LIMIT` (default 0 = no separate cap) caps guests online at once.
- `OFFICIAL_SERVERS` (default `Courtyard`) lists always-running servers, comma-separated.
- `ROOM_LIMIT` (default 24) caps players per server. `SERVER_LIMIT` (default 100) caps servers running at once.
- `EMPTY_MINUTES` (default 5) is how long an empty player server waits before closing.
- `PARTY_LIMIT` (default 4) caps players per party. Servers and parties live in memory, so a restart ends player servers and parties.
- `SUPABASE_SECRET` (optional, Render only): a Supabase secret key. `POST /auth/login` uses it to look up the email for a username with `public.login_email`. Never put it in the game. Without it, only email sign-in works.
- `GET /confirmed` is where Supabase email links land. Set Supabase **Site URL** to `https://<service>.onrender.com/confirmed` and add `https://<service>.onrender.com/**` to its Redirect URLs.
- `REJOIN_GRACE_MS` (default 60000) keeps a dropped player's body so a reconnect comes back as the same entity. `SPAWN_POINTS` (`x,y,z,h;...`) and `SERVER_SPAWNS` (JSON keyed by server id) set where players appear. See "Spawning and identity" in `MULTIPLAYER.md`.
- Friends need `Supabase/friends.sql` (in the Unity project) to have been run in the Supabase SQL editor.
