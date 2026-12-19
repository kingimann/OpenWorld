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

## Lobbies, matchmaking, play and anti-cheat

- **Lobbies.** `create` takes `access`: `public` (listed), `private` (code or password) or `invite` (only invited players, the owner and staff). `server_invite {to}` invites a friend, party member or anyone (owner/staff) for 10 minutes and skips the password. Owners and admins change `access`, `pvp`, name, password and size with `server_settings`.
- **Matchmaking.** `match` (or the older `quick`) puts the player, with their party, into the fullest public server that has room for everyone, or starts a new one once `MATCH_SIZE` (default 1) players are waiting; `match_cancel` leaves the queue. Replies are `{t:"match", state:"found"|"waiting"|"cancelled"}`.
- **In a server (`play.js`).** Chat (server, party, whisper; `/report`, `/mute` for moderators; `CHAT_FILTER` = comma-separated words to mask), shared ground items and chests (first taker wins), the dropped hatchet, health, PvP hits (off unless the server has `pvp`), ping, AFK removal after `AFK_MINUTES` (default 20), and saved progress (`Supabase/gameplay.sql`, saved on leave, every 3 minutes and before a restart).
- **Restarts.** On SIGTERM the server tells everyone `{t:"restart"}`, saves progress and exits after 3 seconds. `MIN_CLIENT` refuses older game builds with `{t:"error", update:true}`; `GET /version` reports it.
- **Anti-cheat (`anticheat.js`).** The server checks movement speed, teleports and flying, reach for pickups, chests and hits, attack and drop rates, message floods and unreadable messages, and keeps an item ledger so nobody can drop, store or save items they never had. Each finding adds points that decay over time; at `AC_WARN` (10) the player is warned, at `AC_KICK` (25) removed from the server, at `AC_BAN` (50) or after `AC_KICKS_TO_BAN` (3) kicks in 10 minutes banned for `AC_BAN_MINUTES` (60). Staff online get `ac_alert`; `ac_log` and `ac_pardon` are staff messages. Bans and the log go to Supabase via `system_ban` / `log_violation` when `SUPABASE_SECRET` is set. Tuning: `AC_ENABLED` (1), `AC_SPEED` (9 m/s), `AC_CLIMB` (7), `AC_FLY_HEIGHT` (6 m), `AC_FLY_SECONDS` (2.5), `AC_DECAY_SECONDS` (10), `AC_EXEMPT_RANK` (2 = admins and the owner are not checked), `AC_STARTER_ALLOWANCE` (12 of each item for the starting pack).
- **Player-hosted servers (`community.js`).** Anyone can run this server on their own machine with `host-server.bat` (or `MASTER_URL=https://<main server> PUBLIC_URL=wss://<their address>/ws HOST_NAME=... npm start`). It announces itself to the main server every 30 seconds and shows in the list as "Player-hosted"; the game connects to it directly. `HOST_OWNER` (username) owns it, `HOST_PASSWORD`, `HOST_PVP=1` and `HOST_REGION` are optional. The main server only lists hosts whose address answers `/health` with the matching key, refuses private addresses (unless `COMMUNITY_ALLOW_LOCAL=1`), caps them at `COMMUNITY_LIMIT` (200) and 3 per address, and drops them 90 seconds after the last announce.
- Saved progress and anti-cheat records need `Supabase/gameplay.sql` (run after `friends.sql`).

## Game content ids (ODHash)

The game names its content (items, clothing, scenes, world cells and more) with ODHash ids: 64-bit xxHash64 values of a normalized name, sent as 16 lowercase hex characters in `h` fields. `odhash.js` computes the same hashes as the game and reads `odregistry.json`, which the Unity editor writes (Studio > ODHash > Rebuild Registry, or `ODHashBatch.Rebuild` in batch mode) with every networked entry, its aliases and its old integer id.

- Ground items, chests and bags accept `{h}`, `{id}` or both. A hash must be a known entry flagged Networked and ClientPlaceable, and must agree with `id` when both are sent; anything else is refused. Every item the server sends out carries both, so old and new games can share a server.
- Saves (`hi`, `hw`) may only name known networked items; an unknown hash is treated as a malformed message by the anti-cheat.
- `hello` carries `reg` (the game's registry hash) and `rc` (its content version). A game whose content version is below the minimum is sent the same "update required" error as an old build (code 4002). `/health` reports `content`.
- Hashes are identifiers, not security tokens: the server still checks ownership, reach and the item ledger.
- With no `odregistry.json` the server behaves as before (old integer ids only).

| Variable | Default | Meaning |
| --- | --- | --- |
| `ODHASH_REGISTRY` | `./odregistry.json` | Registry file written by the Unity editor |
| `ODHASH_MIN_CONTENT` | 0 | Lowest game content version accepted (the registry's own minimum also applies) |
