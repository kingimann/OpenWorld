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
- `MIN_CLIENT` (default 0) is the oldest game build allowed online. `UPDATE_MANIFEST` (optional) is the game's published update list (`https://github.com/kingimann/openworld/releases/latest/download/manifest.json`); the server re-reads it every 5 minutes and also refuses builds below its `minBuild`, so publishing a required update needs no server change. Too-old games get `{t:"error", update:true, minClient, latest}` and open their updater. `GET /version` reports `{minClient, latest, version}`. Game releases are the `game-<build>` releases on this repository; never delete old ones (newer updates link to their files). See `UPDATES.md` in the Unity project.

## Lobbies, matchmaking, play and anti-cheat

- **Lobbies.** `create` takes `access`: `public` (listed), `private` (code or password) or `invite` (only invited players, the owner and staff). `server_invite {to}` invites a friend, party member or anyone (owner/staff) for 10 minutes and skips the password. Owners and admins change `access`, `pvp`, name, password and size with `server_settings`.
- **Matchmaking.** `match` (or the older `quick`) puts the player, with their party, into the fullest public server that has room for everyone, or starts a new one once `MATCH_SIZE` (default 1) players are waiting; `match_cancel` leaves the queue. Replies are `{t:"match", state:"found"|"waiting"|"cancelled"}`.
- **In a server (`play.js`).** Chat (server, party, whisper; `/report`, `/mute` for moderators; `CHAT_FILTER` = comma-separated words to mask), shared ground items and chests (first taker wins), the dropped hatchet, health, PvP hits (off unless the server has `pvp`), ping, AFK removal after `AFK_MINUTES` (default 20), and saved progress (`Supabase/gameplay.sql`, saved on leave, every 3 minutes and before a restart).
- **Restarts.** On SIGTERM the server tells everyone `{t:"restart"}`, saves progress and exits after 3 seconds. Old game builds are refused; see `MIN_CLIENT` / `UPDATE_MANIFEST` above.
- **Anti-cheat (`anticheat.js`).** The server checks movement speed, teleports and flying, reach for pickups, chests and hits, attack and drop rates, message floods and unreadable messages, and keeps an item ledger so nobody can drop, store or save items they never had. Each finding adds points that decay over time; at `AC_WARN` (10) the player is warned, at `AC_KICK` (25) removed from the server, at `AC_BAN` (50) or after `AC_KICKS_TO_BAN` (3) kicks in 10 minutes banned for `AC_BAN_MINUTES` (60). Staff online get `ac_alert`; `ac_log` and `ac_pardon` are staff messages. Bans and the log go to Supabase via `system_ban` / `log_violation` when `SUPABASE_SECRET` is set. Tuning: `AC_ENABLED` (1), `AC_SPEED` (9 m/s), `AC_CLIMB` (7), `AC_FLY_HEIGHT` (6 m), `AC_FLY_SECONDS` (2.5), `AC_DECAY_SECONDS` (10), `AC_EXEMPT_RANK` (2 = admins and the owner are not checked), `AC_STARTER_ALLOWANCE` (12 of each item for the starting pack).
- **Player-hosted servers (`community.js`).** Anyone can run this server on their own machine with `host-server.bat` (or `MASTER_URL=https://<main server> PUBLIC_URL=wss://<their address>/ws HOST_NAME=... npm start`). It announces itself to the main server every 30 seconds and shows in the list as "Player-hosted"; the game connects to it directly. `HOST_OWNER` (username) owns it, `HOST_PASSWORD`, `HOST_PVP=1` and `HOST_REGION` are optional. The main server only lists hosts whose address answers `/health` with the matching key, refuses private addresses (unless `COMMUNITY_ALLOW_LOCAL=1`), caps them at `COMMUNITY_LIMIT` (200) and 3 per address, and drops them 90 seconds after the last announce.
- Saved progress and anti-cheat records need `Supabase/gameplay.sql` (run after `friends.sql`).

## Day, night and weather

Each server has its own clock and weather (`sky.js`), shared by everyone inside it. Nothing runs for empty servers; a server that fills again carries on where it was.

- `DAY_MINUTES` (default 48) real minutes make one game day (speed 30 game seconds per second).
- `START_HOUR` (default 9) is the hour official servers start at; player servers start at a random hour between 7 and 17.
- `START_WEATHER` (default `clear`): one of `clear`, `cloudy`, `rain`, `storm`, `fog`.
- `WEATHER_MIN` / `WEATHER_MAX` (default 8 / 20) real minutes between automatic weather changes, which follow a weighted table. Fog only starts between 3:00 and 10:00. `LIGHTNING_MIN` / `LIGHTNING_MAX` (default 6 / 22) seconds between strikes during a storm (for tests).

Messages:

- `{t:"sky", time, speed, weather, blend, locked, at}` goes to a player on joining, to the server on every change, and every 2 minutes as a drift correction. `time` is game seconds (0–86400) at the server's `at` (ms); `speed` is game seconds per real second (0 = frozen); the game blends to the new weather over `blend` seconds (45 for automatic changes, 8 for staff changes, 0 otherwise).
- `{t:"sky_flash", seed, dist}`: a lightning strike everyone in the server sees; `dist` 0.2 (close) to 1 (far).
- `{t:"sky_get"}` asks for the current `sky`.
- `{t:"sky_set", time?, speed?, dayMinutes?, weather?, lock?, server?}`: `time` in hours 0–24, `speed` 0–720, `dayMinutes` 1–1440 (`speed` wins), `lock: true` stops automatic weather changes. Staff (moderator and up) can set any server, by `server` id or the one they are in; a server's owner can set their own. Invalid fields are ignored; one change a second.
