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

## Player-made scripts

`scripts.js` keeps the objects players place in each server (logic blocks, doors, plates, lamps, crates, signs, pillars, balls) and the node graphs attached to them. The game builds the graphs in its in-game editor (`Assets/Studio/Scripting`).

- Every graph is checked before it is shared: known node types only (`NODE_TYPES`, kept in step with `ScriptLibrary.cs`), at most 200 nodes, 400 links, 40 comments, 32 variables and 48 KB, clean text, links to real ports, Give item limited to plain supplies and at most 5.
- Building: anyone on a player server unless the owner limits it (`script_rules`); staff only on official servers unless `SCRIPTS_OFFICIAL=all`; never guests. Editing and removing: the object's owner, the server owner or staff. Objects must be placed near the player.
- Player events (interact, enter, exit, hit) are numbered and relayed to everyone in the server, so every game runs the same script with the same random numbers. Events a script doesn't listen for are dropped; each player is rate limited.
- Give item is granted only when the object's script has that exact node, at most 20 a minute per player and once every 2 s per node, and goes into the anti-cheat item ledger.
- Objects are kept in the shared placed-object store (`placed.js`), which base building uses too. With `SUPABASE_SECRET` set they are written to Supabase (run `Supabase/placed.sql` once) every few seconds and on shutdown, and come back after a restart: official servers by id, player servers when the same owner creates a server with the same name again. Without it they stay in memory while the server runs.
- Live state (doors, lamps, signs, colours, moved objects, script variables) is reported by the game of the player who has been in the server longest (`placed_state`) and sent to players who join later in `placed_world`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCRIPT_OBJECTS_PER_PLAYER` | 30 | Objects one player may have in a server (staff are exempt) |
| `SCRIPT_OBJECTS_PER_SERVER` | 200 | Objects in one server |
| `SCRIPTS_OFFICIAL` | `staff` | `all` lets every account build on official servers |
| `PLACED_FLUSH_MS` | 5000 | How often changed placed objects are written to Supabase |

## Base building

`build.js` keeps the bases players build (foundations, walls, doorways, doors, windows, floors, stairs, roofs, storage boxes, claim posts) in the same placed-object store as scripts (`cat: "build"`), so they persist the same way (`Supabase/placed.sql`, nothing new to run). The game side is `Assets/Studio/Base`.

- **Who builds.** Same rule as scripts (never guests; the server owner can limit player servers), but official servers allow everyone unless `BUILD_OFFICIAL=staff`.
- **Claims.** A claim post makes a 25 m area where only its authorized list may build, open doors and open boxes. The placer is on the list. Anyone standing at the post can add themselves (up to 16), and anyone on the list can clear it, so a base whose post is reached can be taken over. Claims must be at least 1.26 radii apart.
- **Costs.** Each piece costs firewood, river stone or twine from the pack, checked against the anti-cheat item ledger; removing a piece refunds half. The server owner (or staff) can switch a server to free building (`build_free`), kept with the server's placed data. `BUILD_FREE=1` makes free the default.
- **Damage.** Pieces have health. Owners and their claim can always hit their own pieces; others only on PvP servers. A destroyed doorway takes its door with it; a destroyed box drops its contents in a bag. Repair costs firewood and waits 30 s after the last hit.
- **Checks.** Reach (32 m to place, since Create mode builds from a free camera up to 30 m from the character; 5.5 m to use; 5 m to hit), at most 4 placements a second, one piece per spot, doors only in doorways, box contents checked against the ledger with a revision number. While someone has a piece selected in Create mode (`placed_lock`), nobody else can remove, repair or clear it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BUILD_PIECES_PER_PLAYER` | 400 | Pieces one player may have in a server (staff are exempt) |
| `BUILD_PIECES_PER_SERVER` | 4000 | Pieces in one server |
| `BUILD_OFFICIAL` | `all` | `staff` limits building on official servers to staff |
| `BUILD_FREE` | off | `1` makes building free by default |
