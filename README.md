# Courtyard multiplayer server

Deploy this folder to Render as a Blueprint (`render.yaml`). Set `SUPABASE_URL` and `SUPABASE_KEY` (publishable or anon key). The game connects to `wss://<your-service>.onrender.com/ws`. See `MULTIPLAYER.md` in the Unity project for the full setup.

The server runs the server list and every server (world) in memory: players sign in, browse the list, create or join servers (with optional passwords and unlisted codes), and return to the list when they leave.

- `npm test` runs local checks of the server list, servers, relay, online friends and parties, play, NPCs, wildlife, vehicles, with guests and a stand-in for Supabase.
- `ALLOW_GUESTS=1 npm start` runs a local server without Supabase. Never enable it on Render.
- Guest play uses Supabase anonymous sign-in (turn on **Allow anonymous sign-ins** in Supabase). Tokens whose user has `is_anonymous` are guests (`guest.js`): they can list, join and play and join parties in the same server, but can't create servers, use friends or block. `lobby`, `welcome` and entities carry `guest: true`. `GUEST_LIMIT` (default 0 = no separate cap) caps guests online at once.
- `OFFICIAL_SERVERS` (default `Courtyard`) lists always-running servers, comma-separated.
- `ROOM_LIMIT` (default 24) caps players per server. `SERVER_LIMIT` (default 100) caps servers running at once.
- `EMPTY_MINUTES` (default 5) is how long an empty player server waits before closing.
- `PARTY_LIMIT` (default 4) caps players per party. Servers and parties live in memory, so a restart ends player servers and parties.
- `SUPABASE_SECRET` (optional, Render only): a Supabase secret key. `POST /auth/login` uses it to look up the email for a username with `public.login_email`. Never put it in the game. Without it, only email sign-in works.
- **Steam account linking** uses the same Supabase user ID, progress, roles and inventory as email sign-in. First sign in to a confirmed OpenWorld account, then choose **Link Steam**. Later, choose **Sign in with linked Steam** to sign in to that same account. This never creates an account, changes a password or merges saves.
- `GET /confirmed` is where Supabase email links land. Set Supabase **Site URL** to `https://<service>.onrender.com/confirmed` and add `https://<service>.onrender.com/**` to its Redirect URLs.
- `REJOIN_GRACE_MS` (default 60000) keeps a dropped player's body so a reconnect comes back as the same entity. `SPAWN_POINTS` (`x,y,z,h;...`) and `SERVER_SPAWNS` (JSON keyed by server id) set where players appear. See "Spawning and identity" in `MULTIPLAYER.md`.
- Friends need `Supabase/friends.sql` (in the Unity project) to have been run in the Supabase SQL editor.
- `MIN_CLIENT` (default 0) is the oldest game build allowed online. `UPDATE_MANIFEST` (optional) is the game's published update list (`https://github.com/kingimann/openworld/releases/latest/download/manifest.json`); the server re-reads it every 5 minutes and also refuses builds below its `minBuild`, so publishing a required update needs no server change. Too-old games get `{t:"error", update:true, minClient, latest}` and open their updater. `GET /version` reports `{minClient, latest, version}`. Game releases are the `game-<build>` releases on this repository; never delete old ones (newer updates link to their files). See `UPDATES.md` in the Unity project.

## Lobbies, matchmaking, play and anti-cheat

- **Lobbies.** `create` takes `access`: `public` (listed), `private` (code or password) or `invite` (only invited players, the owner and staff). `server_invite {to}` invites a friend, party member or anyone (owner/staff) for 10 minutes and skips the password. Owners and admins change `access`, `pvp`, name, password and size with `server_settings`.
- **Matchmaking.** `match` (or the older `quick`) puts the player, with their party, into the fullest public server that has room for everyone, or starts a new one once `MATCH_SIZE` (default 1) players are waiting; `match_cancel` leaves the queue. Replies are `{t:"match", state:"found"|"waiting"|"cancelled"}`.
- **In a server (`play.js`).** Chat (server, party, whisper; `/report`, `/mute` for moderators; `CHAT_FILTER` = comma-separated words to mask), shared ground items and chests (first taker wins), building doors (`door` messages; open doors are sent to players who join later, at most 2,000 per server, 8 changes per player per 2 s, reach-checked), the dropped hatchet, health, PvP hits (off unless the server has `pvp`), ping, AFK removal after `AFK_MINUTES` (default 20), and saved progress (`Supabase/gameplay.sql`, saved on leave, every 3 minutes and before a restart).
- **Weapons (`weapons.js`).** Blades, bars, the recurve bow and the firearms from the game's weapon slots, with the server deciding every point of damage. `arm {w, aim}` says which weapon (ODHash id, `""` for none) is drawn; the server checks it against its table, remembers it and relays `arm {id, w, aim}` (arriving players get `arms {list}`). `shot {w, x, y, z, dx, dy, dz}` is one trigger pull: it must be the drawn ranged weapon, no sooner than 70% of the weapon's interval after the last shot and no more than the interval allows over 2 s (anti-cheat `rate`), and is relayed as `shot {id, w, ...}`. Weapon hits are `hit {id, k, w, n}` with k 10 (melee weapon) or 11 (shot) and n pellets: besides the usual PvP and protection rules the weapon must be drawn, a melee weapon keeps its swing time and reach (+1.5 m), a shot needs a shot with that weapon in the last 2.5 s with pellets left and the target within the weapon's range (+3 m). Damage comes from the table (machete 30, crowbar 24, ash bat 18, bow 34, pistol 16, carbine 14, shotgun 7 a pellet falling to 40% from 8 m to its range, at most 60 a hit) and the victim's `hurt` carries `w`. Hits with an undrawn weapon, without a shot or with too many pellets count as anti-cheat `weapon` (3 points). Ammo and weapons (InventoryModel ids 17-27), like food and drink (28-33), are ordinary ground items, chest contents and saved items; the hatchet (16) is still per-player gear.
- **Dropped items (`drops.js`, `play.js`).** Each server's owner picks what happens to items dropped on the ground: `save` (kept, also across restarts: each ground item is a placed-store record, cat `drop`, restored after `placed.ready`; at most `DROP_SAVE_MAX`, 600), `expire` (gone after `minutes`, `item_gone` to everyone) or `destroy` (the drop is charged to the item ledger and the dropper gets `item_destroyed {ref}`; starting items and animal loot still appear and expire). Set with `create {drops, dropMinutes}` or `server_settings {drops, dropMinutes}` (owner/admin), shown as `drops`/`dropMinutes` in server info and `world`, changes broadcast as `drops {drops, dropMinutes, text}`. Default: `DROP_MODE` (`expire`) and `DROP_MINUTES` (30); dedicated servers use `HOST_DROPS`/`HOST_DROP_MINUTES` (dashboard, live). Death bags and the hatchet are not covered. Tests: `node test-drops.js`.
- **Death and respawn (`play.js`, `server.js`).** When a player dies the game sends `bag_drop {ref, x, y, z, items}`; the server keeps only stacks its item ledger allows, names it "Name's bag" and broadcasts `bag {b, rev, x, y, z, name, items, by, ref}` (joining players get `bags` in `world`). Taking from or adding to a bag is `bag_set {b, rev, items}` (same rev and ledger rules as chests); an empty bag or one older than `BAG_MINUTES` (10) goes with `bag_gone {b}`, at most 60 per server. `bed {x, y, z, h}` places the player's one sleeping bag in that server (`remove: true` takes it away), answered with `bed {bed}`. `respawn {at}` takes `spawn`, `bed` or `party` (next to a party member who is up), falls back to a spawn point, waits until 4 s after a knockout, and gives 8 s of protection: `shield {id, s}` (hits on a protected player are refused; attacking ends it, `s: 0`).
- **Restarts.** On SIGTERM the server tells everyone `{t:"restart"}`, saves progress and exits after 3 seconds. Old game builds are refused; see `MIN_CLIENT` / `UPDATE_MANIFEST` above.
- **Anti-cheat (`anticheat.js`).** The server checks movement speed, teleports and flying, reach for pickups, chests, doors and hits, attack and drop rates, message floods and unreadable messages, and keeps an item ledger so nobody can drop, store or save items they never had. Each finding adds points that decay over time; at `AC_WARN` (10) the player is warned, at `AC_KICK` (25) removed from the server, at `AC_BAN` (50) or after `AC_KICKS_TO_BAN` (3) kicks in 10 minutes banned for `AC_BAN_MINUTES` (60). Staff online get `ac_alert`; `ac_log` and `ac_pardon` are staff messages. Bans and the log go to Supabase via `system_ban` / `log_violation` when `SUPABASE_SECRET` is set. Tuning: `AC_ENABLED` (1), `AC_SPEED` (9 m/s), `AC_CLIMB` (7), `AC_FLY_HEIGHT` (6 m), `AC_FLY_SECONDS` (2.5), `AC_DECAY_SECONDS` (10), `AC_EXEMPT_RANK` (2 = admins and the owner are not checked), `AC_STARTER_ALLOWANCE` (12 of each item for the starting pack).
- **Combat (`play.js`).** PvP is server-authoritative. The game sends `hit {id, k}` (k: 0 punch, 1 kick, 2 hatchet) when its blow reaches another player; the server refuses it unless the server has `pvp`, both players are up, the hitter is within `HIT_RANGE` + 1 m and 450 ms have passed (anti-cheat reach/rate otherwise). It subtracts `HIT_DAMAGE` (8, 12, 25) from the health it keeps, sends the victim `hurt {by, name, dmg, k, hp}`, everyone else `hp {id, hp}`, and at zero everyone `downed {id, name, by, byName}` (a fall or starvation within 10 s of a hit credits the hitter). Health reports from the game (`hp`) are taken when they drop; rises come out of a heal budget (50, refilling 1 per second) and anything above it is corrected with `hp_fix {hp}`. A respawn after a knockout resets health to 100. Changing `pvp` broadcasts `pvp {pvp}`.
- **NPCs (`npc.js`).** Every game walks NPCs along the same routes from the world seed and the server clock (`npc_clock {c}` -> `npc_clock {c, now}`; `pong` also carries `now`), so the server only keeps NPCs something happened to, up to `NPC_LIMIT` (default 400) per server; idle, healthy, free records are forgotten after 10 minutes. Joining players get `npcs {now, list:[{id, hp, max, down, owner, ph, x, y, z, h}]}`. Ids are up to 48 characters of letters, digits and `_-/.:`.
  - `npc_claim {id, max, x, y, z, h}` asks to drive an NPC that reacted (granted when it is free, its owner left or has been silent for 3 s; never while down; `max` 20-300). Grants go to everyone as `npc_own {id, owner}`; a refusal tells only the asker the current owner.
  - `npc_state {id, x, y, z, h, mx, my, yw, f, r, s}` from the owner only (about 12 a second per player, nothing faster than 14 m/s) is relayed to the others.
  - `npc_release {id, ph}` hands the NPC back to its route at phase `ph` seconds; it is broadcast, and also sent for each NPC an owner had when they leave.
  - `npc_hit {id, k, max}` (any server, PvP or not; 450 ms between swings, reach checked when the NPC's position is recent) takes `HIT_DAMAGE` off its health: everyone gets `npc_hp {id, hp, max, by, k}`, a free NPC is now driven by the hitter, and at zero `npc_down {id, by, byName}`. After `NPC_RESPAWN_SECONDS` (default 180) it gets up: `npc_up {id}`.
  - `npc_strike {id, target, k, name}` from the owner says its NPC hit a player: within `HIT_RANGE` + 1.5 m of the NPC's last position, 600 ms apart, it deals 6, 9 or 18 (whether or not PvP is on). The player gets `npc_hurt {id, name, dmg, k, hp}`, the others `hp`, and at zero everyone `downed` with `byName` set to the NPC's name.
- **Vehicles (`vehicles.js`).** Seats and driving are shared by everyone in a server (the full protocol is `PROTOCOL.md` in the Unity project). Kinds `k`: 0 car (4 seats), 1 pickup (2), 2 motorbike (2), 3 van (3), 4 police car (4), 5 bicycle (1); seat 0 drives. Vehicle ids are 1–40 of `[A-Za-z0-9_-]` (parked cars use `p<cx>_<cz>_<i>`).
  - `{t:"veh_enter", id, k, seat, x,y,z, ry}` asks for a seat (the position is only used the first time the server hears of `id`). The player must be in a server, not already seated, within 7 m, and the seat free. Accepted: everyone in the server (sender included) gets `{t:"veh_enter", id, k, seat, pid, n, x,y,z, qx,qy,qz,qw}`; refused: the sender gets `{t:"veh_deny", id, msg}`.
  - `{t:"veh_exit", id}` → everyone gets `{t:"veh_exit", id, seat, pid, n}`. The server also sends it when a seated player leaves the server, disconnects, respawns or is knocked down (`hp` 0).
  - `{t:"veh", id, x,y,z, qx,qy,qz,qw, vx,vy,vz, s, g, b, e, l, sr, hp, fu}` from the driver only (up to 20/s; reports under 40 ms apart are ignored). The server checks horizontal speed (≤ `AC_VEHICLE_SPEED` × dt + 3 m) and climb (≤ 12 m/s), keeps `hp` and `fu` from rising (only `veh_fuel` and `veh_repair` raise them), keeps `e`, `l` and the siren `sr` (0/1) when missing, and drops non-finite numbers. Good reports go to the others as `{t:"veh", ..., pid}`; a bad one is an anti-cheat `speed` flag and the driver gets `{t:"veh_fix", id, x,y,z, qx,qy,qz,qw}` (the last accepted pose).
  - `{t:"veh_horn", id}` from the driver only, at most one per 400 ms (extra ones are dropped); the others get `{t:"veh_horn", id, pid}`.
  - `{t:"veh_hit", id, pid}`: the driver of `id` ran into player `pid`. Only with PvP on, and only for a target in the server who is not the sender, not seated and not down; the same driver can hurt the same player once per 800 ms. The vehicle's speed `hypot(vx, vz)` from its last report (at most 1 s old) must be at least 4 m/s, and the target within 3.5 m + speed × 0.2 of the vehicle (otherwise an anti-cheat `reach` flag). The server works out the damage: `clamp(round((speed − 3) × 2.2), 6, 40)`, × 0.6 for a motorbike, × 1.15 for a van, × 0.3 for a bicycle, as blow kind `k:3`. It goes through the optional `damage(world, attacker, target, dmg, k)` hook passed to `createVehicles` (servers that keep health); without it the target gets `{t:"hurt", by, name, dmg, k:3}` and applies it itself.
  - Pushed empty vehicles: a player who is not seated may send `veh` reports (plus `k`) for a vehicle with nobody in seat 0, when they are within 10 m of it. One pusher at a time: someone else can take over once the pusher has been quiet for 1.5 s. An unknown id is created from the report (valid `k`, the pusher within 10 m of the reported position, `VEH_LIMIT` applies) with all seats empty. Same speed checks and `veh_fix` as a driver; `hp`, `fu`, `e` and `l` stay as they were and `s`, `g`, `b` go out as 0. The others get `{t:"veh", ..., k, pid, push:1}`. A driver taking seat 0, or the pusher leaving the server, clears the pusher. A driver can push too: their reports for another id are pushes, with the 10 m measured from the vehicle they drive (passengers can't push). Pushers can't change `sr` either.
  - `{t:"veh_fuel", id, fu}` from the driver of `id`, or from a player on foot within 6 m. The vehicle must be known and slower than 1.5 m/s; bicycles ignore it. Fuel rises toward `min(100, fu)` by at most 20 per second since the vehicle's last refuel (the first allows 20, at most 5 s count) and never goes down.
  - `{t:"veh_repair", id}` from a player on foot within 5 m of a known vehicle slower than 1.5 m/s: `hp` + 35 (up to 100), one repair per 3 s per player.
  - `{t:"veh_place", id, k, paint, x,y,z, qx,qy,qz,qw}`: Create mode placed a vehicle. `id` is `b` + 8 hex chars, the spot within 60 m of the player, an id not in use; the others get it with `pid` and it is in `veh_all` from then on. A player keeps 5 placed vehicles: the sixth replaces their oldest empty one, announced as `{t:"veh_gone", id}`. Refusals come back as `veh_deny`.
  - Both answer with `{t:"veh_state", id, hp, fu, pid}` to everyone in the server (sender included) when something changed.
  - `{t:"veh_all", list:[{id,k,x,y,z,qx,qy,qz,qw,hp,fu,e,l,sr,seats:[pid or ""]}]}` arrives right after `welcome` with every vehicle the server knows in that server.
  - While seated, and for 4 s after leaving the seat, the player's own movement check uses the vehicle limit (and no fly check while seated). `AC_VEHICLE_SPEED` (48 m/s) sets it; `VEH_LIMIT` (200) caps vehicles kept per server (the oldest empty one goes when full). A server's vehicles go away when it closes.
- **Proximity voice (`voice.js`).** The game sends 40 ms voice frames (IMA ADPCM, 16 kHz mono, about 8 KB/s while talking) as binary WebSocket messages. The server relays each frame, tagged with the speaker's netId, only to players in the same server within `VOICE_RANGE` metres (default 40) of the speaker's last accepted position. Blocked pairs never hear each other, staff mutes (`/mute`) silence voice as well as chat, and voice has its own limit of 30 frames a second (real time is 25). Nothing is decoded or stored. `VOICE_OFF=1` turns it off. The lobby message carries `voice` and `voiceRange`.
- **Wildlife (`wildlife.js`).** Pigeons, sparrows, stray dogs, cats and deer. Like NPCs, every game places animals from the world seed and wanders them on the NPC clock, so the server only keeps animals something happened to, up to `WILD_LIMIT` (default 300) per server. Species `s`: 0 pigeons, 1 sparrows, 2 dog, 3 cat, 4 deer. Joining players get `wilds {list:[{id, hp, max, down, owner, x, y, z, h}]}`.
  - `wild_claim {id, s, max, x, y, z, h}` asks to drive a scared animal (same rules as `npc_claim`); grants go to everyone as `wild_own {id, owner}`. Health comes from the species (dog 40, cat 20, deer 60); a flock's health is its bird count (`max`, at most 12 pigeons or 8 sparrows).
  - `wild_state {id, x, y, z, h, m}` from the owner only (about 14 a second per player; no faster than the species can move) is relayed. `wild_release {id}` hands it back to its path (also sent for an owner's animals when they leave).
  - `wild_hit {id, s, k, max}` (`k` 0 punch, 1 kick, 2 hatchet, 3 melee weapon, 4 shot; reach checked when the position is recent) costs 8/12/25/25/15, or one bird from a flock: everyone gets `wild_hp {id, hp, max, by}`, and at zero `wild_down {id, by, byName}`. After `WILD_RESPAWN_SECONDS` (default 240): `wild_up {id}`.
  - Loot: right after `wild_down` the server drops the animal's loot (`LOOT` in `wildlife.js`) as ordinary ground items where it was last seen (where the killer stands when the server never saw it): `item {item:{n, id, h, a, x, y, z, ry}, by}` with `by` the killer's client id and no `ref`. Deer: one stack of 3 raw meat (42) and 1 animal hide (44); a pigeon flock: 1 raw meat; sparrows, dogs and cats: nothing. Games don't make loot themselves while online. See "Campfires and cooking".
  - `wild_bite {id, target}` from a dog's owner: within 3.6 m of the dog's last report, a second apart, it deals 6 (PvP or not). The player gets `wild_hurt {id, name, dmg, hp}`, the others `hp`.
- **Player-hosted servers (`community.js`).** Anyone can run this server on their own machine with `host-server.bat` (or `MASTER_URL=https://<main server> PUBLIC_URL=wss://<their address>/ws HOST_NAME=... npm start`). It announces itself to the main server every 30 seconds and shows in the list as "Player-hosted"; the game connects to it directly. `HOST_OWNER` (username) owns it, `HOST_PASSWORD`, `HOST_PVP=1`, `HOST_MAP` (`city`, `flat` or `voxel`) and `HOST_REGION` are optional. The main server only lists hosts whose address answers `/health` with the matching key, refuses private addresses (unless `COMMUNITY_ALLOW_LOCAL=1`), caps them at `COMMUNITY_LIMIT` (200) and 3 per address, and drops them 90 seconds after the last announce. **Dedicated servers** (a VPS or spare PC with nobody playing on it) are covered in [DEDICATED.md](DEDICATED.md): a one-command Linux install (`deploy/install.sh`, systemd), Docker (`Dockerfile`, `docker-compose.yml`) and a web dashboard at `/admin` (`admin.js`: status, players, kick/ban, console, settings, sky, backups, restart). `dedicated.js` keeps the dashboard's settings in `DATA_DIR/server.json` (they win over the environment) and, without `SUPABASE_SECRET`, saves placed objects to `DATA_DIR/worlds/` instead of memory. The main server has no dashboard unless `ADMIN_TOKEN` is set. Tests: `node test-admin.js`.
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

## Quests

`quests.js` checks quest rewards and relays party quest progress. It reads `quests.json`, which must stay in step with the game's `Assets/Studio/Resources/StudioQuests.json`.

- `quest_claim {q}`: the game asks for a finished quest's reward. The server pays each quest once per account (repeatable quests after their cooldown), at most 6 claims a minute, adds the reward to the anti-cheat item ledger so the items can be dropped and saved, and replies `quest_reward {q, ok, why}`.
- Paid quests are stamped into every saved player state (`data.quests`), so a reward can't be claimed again in a later session.
- `quest_progress {q, o, n}` (party quests only) and `quest_share {q}` are relayed to party members in the same server, skipping blocked players.

`npm test` runs `test-quests.js` too.

## Shops and coins

`shop.js` (wired in through `play.js`) keeps every account's coin purse and checks trades with shopkeeper NPCs. It reads `shops.json`, which must stay in step with the game's `Assets/Studio/Resources/StudioShops.json`.

- The purse arrives with the saved player state (`data.coins`; `start` coins for a new account or a guest) and is sent to the game as `wallet {coins}`. The server writes its own number into every save the game sends, so a save can't raise it.
- `shop_trade {r, n, x, y, z, buy, sell}` trades with shopkeeper `n` (`<cx>_<cz>/k<i>`), with `buy` and `sell` as id/amount pairs. The shop kind comes from the id (FNV-1a, like the game). The server checks that the player is in a server and up, the shopkeeper stands in their own city cell within 4.5 m of the player and isn't knocked out (`npc.js` records win over the game's position), every bought item is in stock (at most 20 of one), the purse covers it, and every sold item passes the anti-cheat item ledger. Bought items go into the ledger. At most one trade every 250 ms and 30 a minute. Reply: `shop_result {r, ok, why, coins}`; the game changes the pack only on `ok`.

`npm test` runs `test-shop.js` too.

## Cash and banks

Money is cash: item 45 (`item/cash`, bank notes, `weapon-table.js` `CASH`), a stack holds up to $10,000 (`CASH_STACK`). It lies in the pack, drops on the ground, goes into chests, bags, boxes and lockers and can be handed to other players by dropping it. The purse above is the one balance behind it: `anticheat.js` `useCash` (set up in `play.js`) makes the item ledger for id 45 the purse itself, strict for everyone (no starting allowance, staff included). So every drop, pickup, chest move, death bag, quest reward (`quests.json` rewards may use item 45), script payment, shop trade and bank move changes the purse, and the server sends `wallet {coins}` each time. The game keeps its cash items equal to the purse (it adds or removes notes, and drops what doesn't fit, which the server sees as a normal drop). Saves never raise it: the server writes `coins` into every save and ignores the cash in the saved pack. Staff `/give` with item 45 adds dollars to the purse.

Player scripts: `Take cash` (`script_cash {id, node, op:"take", n, r}`) moves dollars from the player's purse into the object's till (placed meta `till:<id>`), `Give cash` (`op:"give"`) pays out of the till; only objects on official servers (built by staff unless `SCRIPTS_OFFICIAL=all`) may pay more than their till holds. The node must be in the object's script with that amount ($1 to $1000), within reach, rate limited like Give item. Reply `script_cash {r, ok, why, op}`. `Has cash` is read in the game from the purse.

`bank.js`: in about one city cell in four (`BANK_EVERY`), the first shopkeeper (`<cx>_<cz>/k0`, FNV-1a of `"bank:" + id`, the game's `StudioBank.IsTeller`) is a bank teller instead of a shop, with an ATM beside the counter (`<id>/atm`). Accounts are per player account, never for guests. Messages: `bank_hello` (reply `bank_state {open, balance}`), `bank_open`, `bank_deposit {a}`, `bank_withdraw {a}`, `bank_transfer {a, to}` (username, or display name when only one player has it), each with `r` and the bank point `b, x, y, z`; reply `bank_result {r, ok, why, open, balance, coins}`. The server checks the bank point like a shopkeeper (own city cell, 4.5 m, a knocked-out teller can't serve but the ATM can), at most 20 bank actions a minute and one at a time per player, amounts $1 to $999,999. Deposits spend cash from the purse first and give it back if the bank can't be written; withdrawals only pay what the account gave up. A player who gets a transfer while online hears `bank_state` and a notice. Accounts live in Supabase with the secret key (`supabase/bank.sql`: `bank_accounts`, `bank_log`, `bank_get/open/move/transfer`, service_role only, run after `friends.sql`), in `DATA_DIR/bank.json` on a player-hosted server without it, else in memory. `npm test` runs `test-bank.js`.

## Survival needs (hunger and thirst)

`needs.js` (wired in through `play.js`) checks the game's hunger and thirst bars (`Assets/Studio/Survival`). The game drains its bars faster or slower with sprinting, cold, perks and an open pack, so the server keeps a ceiling per player instead: the most hunger and thirst (0-100) they can legitimately have. It drains at `NEEDS_SLACK` x the base rate while the player is in a server, food raises it, and the game's bars may never sit above it.

- Entering a server world: `needs {hu, th}` (rounded to 0.1). It also tells the game that this server runs needs, so the game stops applying its own hunger and thirst damage.
- The game reports `needs {hu, th}` every few seconds (reports under 500 ms apart are dropped, non-finite values ignored). The lower of the report and the ceiling becomes the ceiling; a report more than 1 point above it is answered with `needs_fix {hu, th}`.
- `eat {id, h}` (old id and/or ODHash id) eats one item from `food-table.js` (kept in step with the game's `StudioFood.cs`): water flask 1 (thirst +40), apple 2 (+30/+5), canned beans 28 (+40/0), bread loaf 29 (+30/-5), energy bar 30 (+12/0), soda can 31 (+5/+25), water bottle 32 (0/+45), coffee thermos 33 (0/+15). At most one every 400 ms and 30 a minute, the player must be up, and the item must pass the anti-cheat item ledger (a light `items` flag at most every 10 s, like ammo). Reply `ate {id, hu, th}`; anything refused gets `needs_fix {hu, th}`.
- A ceiling hunger of 0 costs `NEEDS_STARVE_DAMAGE` hp a second, thirst 0 `NEEDS_THIRST_DAMAGE` (both add up), applied in whole points: the player gets `needs {hu, th, hp, why}` (`why` is `thirst` when parched, else `hunger`), everyone else `hp {id, hp}`, and at zero everyone `downed` (a hit within 10 s credits the hitter).
- Saved progress carries `hunger` and `thirst`: they start the ceiling (100 when missing), and every save is written with values no higher than the ceiling. A respawn after a knockout and a staff heal refill both to 100.
- Food and drink (InventoryModel ids 28-33: `food/canned_beans`, `food/bread_loaf`, `food/energy_bar`, `drink/soda_can`, `drink/water_bottle`, `drink/coffee_thermos`) are ordinary ground items, chest contents, shop stock (general store and provisions) and saved items.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NEEDS` | on | `off` turns hunger and thirst checks off (no messages, no damage) |
| `NEEDS_HUNGER_PER_MINUTE` | 12 | Base hunger drain (points a minute) |
| `NEEDS_THIRST_PER_MINUTE` | 20 | Base thirst drain (points a minute) |
| `NEEDS_SLACK` | 0.5 | The ceiling drains at this fraction of the base rate (the game may drain slower with a perk or the pack open) |
| `NEEDS_STARVE_DAMAGE` | 1.2 | Health lost a second at hunger 0 |
| `NEEDS_THIRST_DAMAGE` | 1.6 | Health lost a second at thirst 0 |

`npm test` runs `test-needs.js` too.

## Fishing

`fishing.js` (wired in through `play.js`) checks catches from the game's fishing rod (`Assets/Studio/Fishing`). The game shows the cast and the reeling minigame; the server decides what bites and whether a catch counts.

- `fish_cast {n, x, y, z, bait}`: cast number `n` landed at x/y/z. The player must be in a world and up, hold a fishing rod (id 40, `tool/fishing_rod`) in the anti-cheat item ledger, cast within 22 m and no sooner than 1.2 s after the last cast. With `bait` one bait (41, `item/bait_worms`) is consumed from the ledger. The server rolls the fish from the world's sky (time of day and weather, see `fish-table.js`, kept in step with the game's `StudioFish.cs`) and answers `fish_bite {n, s, f}`: the bite comes after `s` seconds and the fish fights with strength `f`.
- `fish_reel {n, ok, s}`: the minigame ended. A catch must match the cast, come at least 1.5 s + 3 s x fight after the bite (sooner flags anti-cheat `fishing` and loses the fish), within 90 s, with the player still within 7 m of where they stood, and under `FISH_PER_10_MIN`. The fish enters the item ledger and the player gets `fish_caught {n, id, h, kg}` (old id, ODHash id, weight). Anything refused gets `fish_lost {n, why}`.
- `fish_cancel {n}` drops the cast.
- Fish (ids 34-39: `fish/bluegill`, `fish/carp`, `fish/perch`, `fish/catfish`, `fish/trout`, `fish/golden_koi`) are food in `food-table.js` (`eat`), and fish, rod and bait are ordinary ground items, chest contents, shop stock and saved items. Koi are rare and favour storms and bait, catfish bite best at night and in rain, trout at dawn and in rain or fog.

| Variable | Default | Meaning |
| --- | --- | --- |
| `FISHING` | on | `off` ignores fishing messages (the game then fishes offline-style only when not in a server) |
| `FISH_PER_10_MIN` | 40 | Most catches a player may land in ten minutes |

`npm test` runs `test-fishing.js` too.

## Campfires and cooking

`camp.js` (wired in through `play.js`) keeps the campfires of each server and times cooking. Animals drop meat and hide (see Wildlife above).

| Item | Id | ODHash name | Use |
| --- | --- | --- | --- |
| Raw meat | 42 | `food/raw_meat` | `eat`: hunger +15, thirst 0; cooks into cooked meat. Shops buy it for 1 |
| Cooked meat | 43 | `food/cooked_meat` | `eat`: hunger +45, thirst -5. Shops buy it for 2 |
| Animal hide | 44 | `item/animal_hide` | Material, not edible. Shops buy it for 4 |

| Animal | Loot |
| --- | --- |
| Deer | 3 raw meat (one stack) + 1 animal hide |
| Pigeons (flock) | 1 raw meat |
| Sparrows, dog, cat | nothing |

- `fire_build {ref, x, y, z}`: within 6 m of the player, at most one every 500 ms, and it costs 3 firewood (item 4) from the anti-cheat item ledger. At most `CAMP_LIMIT` fires per server and 3 per player: past either, the oldest (of the server, or of that player's) goes out first. Everyone, the builder too, gets `fire {fire:{id, x, y, z, left}, ref, by}` (`id` like `f1a`, `left` the seconds it still burns, `by` the builder's client id). Refused: `fire_denied {ref, why}` to the builder.
- `cook {fire}` puts one raw meat (42, from the ledger) on a server fire within 5 m, or on one of the fixed park camp sites (`c<x>_<z>`, which the server can't see and accepts). At most 4 pieces cook at once per player. Refused: `cook_denied {fire, why}`.
- `cooked {fire}` takes one cooked meat off: it needs a piece put on at least 0.8 x `CAMP_COOK_SECONDS` ago, and cooked meat (43) goes into the ledger (so it can be eaten, dropped or sold). Too early: an anti-cheat `rate` flag and nothing else.
- `fire_out {id}` from the builder (or staff) puts a fire out: everyone gets `fire_out {id}`. Fires that burn down after `CAMP_FIRE_SECONDS`, or are replaced by the limits, send the same message.
- Entering a server: `fires {list:[{id, x, y, z, left}]}`.
- Camp messages: at most 6 a second per player (floods are dropped and counted).

| Variable | Default | Meaning |
| --- | --- | --- |
| `CAMP_LIMIT` | 40 | Campfires per server (the oldest goes out first) |
| `CAMP_FIRE_SECONDS` | 600 | How long a campfire burns |
| `CAMP_COOK_SECONDS` | 8 | Cooking time of one raw meat (the server accepts 80% of it) |

Raw meat, cooked meat and the hide are ordinary ground items, chest contents and saved items (`ITEM_MAX` 44; fishing owns 34-41). They joined `odregistry.json` by hand (content version 6) with the same ids the game computes; the registry `hash` is stale until the next Unity registry rebuild, so games report a different hash and are accepted as "compatible". `npm test` runs `test-camp.js` too.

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

## Server permissions and world editing

`perms.js` decides who may do what on a player's server. The player who made the server (and whoever owns it now) may do everything; staff may do everything everywhere; guests get nothing; on official servers only staff (and a community host) get anything from here, and each module keeps its own official-server rule.

- **Flags:** `build` (place new objects), `edit` (change or delete other players' objects), `world` (edit the generated city), `terrain` (shape ground without a claim), `scripts` (write visual scripts), `import.model`, `import.texture`, `import.sound` (`import` = all three), `kick` (remove, ban and unban players), `manage` (change other players' permissions; only the owner hands out `manage`).
- **Roles** are presets: player (nothing extra), builder, moderator, admin. **Everyone** defaults per flag (build and scripts on, the rest off; `build` for everyone is the old scripts switch).
- **Kick and ban:** `perm_kick` removes a player now; with `ban` (minutes, 0 = for good) they can't come back. Bans are kept with the server. Nobody removes the owner or the player who made the server.
- Kept per server in the placed store (meta `perms`), nothing new to run in Supabase. Modules ask with `allows(world, c, flag)`.

`worldedit.js` keeps the owner's changes to the generated city: every moved, turned, resized, deleted or added building, tree, lamp, bench, fountain, planter, sign, parked vehicle, fuel pump or loot spot, and the Courtyard's own objects, as one record per object in the placed store (`cat: "wedit"`, ids `w:<cx>_<cz>/<kind><n>`). The city is still generated from the seed; joining players get the changes in `placed_world` and the game applies them. Needs the `world` flag; Create mode holds an edit lock on the selected object.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORLD_EDITS_PER_SERVER` | 6000 | Changed city objects one server may keep |

## Base building

`build.js` keeps the bases players build (foundations, walls, doorways, doors, windows, floors, stairs, roofs, storage boxes, claim posts) in the same placed-object store as scripts (`cat: "build"`), so they persist the same way (`Supabase/placed.sql`, nothing new to run). The game side is `Assets/Studio/Base`.

- **Who builds.** Same rule as scripts (never guests; the server owner can limit player servers), but official servers allow everyone unless `BUILD_OFFICIAL=staff`.
- **Claims.** A claim post makes a 25 m area where only its authorized list may build, open doors and open boxes. The placer is on the list. Anyone standing at the post can add themselves (up to 16), and anyone on the list can clear it, so a base whose post is reached can be taken over. Claims must be at least 1.26 radii apart.
- **Costs.** Each piece costs firewood, river stone or twine from the pack, checked against the anti-cheat item ledger; removing a piece refunds half. The server owner (or staff) can switch a server to free building (`build_free`), kept with the server's placed data. `BUILD_FREE=1` makes free the default.
- **Damage.** Pieces have health. Owners and their claim can always hit their own pieces; others only on PvP servers. A destroyed doorway takes its door with it; a destroyed box drops its contents in a bag. Repair costs firewood and waits 30 s after the last hit.
- **Doors.** A fitted `Door` needs an empty doorway. A `Garage door` includes its frame and occupies a free wall edge. It has 500 HP and costs 6 firewood, 2 stone and 2 twine. Both accept eight finishes. A garage door opens overhead by default (`doorMotion` 8), with double swing (3) and split slide (6) also available. Both `build_rules` and `/health` report `garageDoors: 1`.
- **Checks.** Reach is 32 m to place, 5.5 m to use (6 m for garage doors) and 5 m to hit. The server limits placements to four per second, checks for occupied slots and verifies box contents against the item ledger and revision number. While someone has a piece selected in Create mode (`placed_lock`), nobody else can remove, repair or clear it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BUILD_PIECES_PER_PLAYER` | 400 | Pieces one player may have in a server (staff are exempt) |
| `BUILD_PIECES_PER_SERVER` | 4000 | Pieces in one server |
| `BUILD_OFFICIAL` | `all` | `staff` limits building on official servers to staff |
| `BUILD_FREE` | off | `1` makes building free by default |

## Apartments

`apartments.js` lets players rent the flats in the city's apartment buildings (the game's `Assets/Studio/Apartments`). The full message list is in the shared protocol (`apt_hello`, `apt_rent`, `apt_leave`, `apt_share`, `apt_open`, `apt_box`, `apt_furn`, `apt_furn_del`, `respawn {at:"home"}`; replies `apts`, `apt`, `apt_result {r, ok, why, coins}`, `apt_box`, `wallet`).

- **Renting.** Accounts only (guests are told to make one), one flat per player per server, paid from the shop purse (`shop.js`). Renting again extends by `APT_DAYS`, never more than `APT_MAX_DAYS` ahead. The player stands within 6 m of the flat's door; the respawn spot, furniture and the player when furnishing or using the locker are within 16 m across and 5 m up or down from it.
- **Keys.** The tenant, and their party when the tenant shares the flat (`apt_share`). A rented flat's door (`<unit id>/door`) stays shut for everyone else (`play.js` door). Moving out (`apt_leave`) needs an empty locker and sells the furniture back at half price.
- **Locker.** 48 stacks, like a storage box: a revision number and the anti-cheat item ledger; refused changes get the contents back, other key-holders see changes.
- **Furniture.** Bed 60, Sofa 45, Armchair 25, Table 20, Chair 8, Desk 30, Bookshelf 35, Wardrobe 40, Rug 15, Lamp 12, Plant 10, TV 70 coins; at most 40 pieces; removing refunds half (rounded down). `respawn {at:"home"}` wakes the tenant on their bed, else at the spot sent when renting.
- **Expiry.** After its time the flat is free for anyone. The tenant gets the locker and furniture back if they rent it again within `APT_KEEP_DAYS`; another tenant gets it empty. Records are removed after the keep period.
- Flats are kept in the placed-object store (`cat: "apt"`, id `apt:` + FNV-1a of the unit id; nothing new to run in Supabase) and are private: `placed_world` never includes them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APT_PRICE` | 120 | Coins for one rental period |
| `APT_DAYS` | 7 | Real days one payment lasts |
| `APT_MAX_DAYS` | 28 | Most days a flat can be paid ahead |
| `APT_KEEP_DAYS` | 7 | Days an expired flat's locker and furniture wait for the same tenant |
| `APT_PER_PLAYER` | 1 | Flats one player may rent in a server |
| `APT_SWEEP_MS` | 30000 | How often expired flats are announced and old records removed |

`npm test` runs `test-apartments.js` too.

## Progression

`progress.js` keeps each player's XP, level, skills, perks, lifetime stats and achievements. It never takes the game's word for anything: `send()` and `broadcast()` in `server.js` pass the messages listed in `TAPPED` to it, so XP follows what the server already accepted.

| Source | Message | XP |
| --- | --- | --- |
| Quests | `quest_reward` with `ok` (`quests.js`) | 75 + 25 per objective (up to 8), repeatable quests 40 |
| Combat | `hurt` (PvP blow), `downed` (PvP knockout), `npc_hp`, `npc_down` | 2, 40 (the same victim once per 10 min), 1, 20 (the same NPC once per 2 min) |
| Looting | `took` (not your own drop), `chest` (once per chest per server), `bag` (not your own, once per bag) | 1, 8, 6 |
| Driving | `veh` as the driver | 1 per 100 m |
| Building | `build_piece` for a new piece | 4 |

Each source has an hourly budget (quests 4000, combat 1500, looting 600, driving 600, building 800); stats keep counting past it. Levels need 100 XP, then 50 more for each level after (cap 60), and each level gives a perk point. The game asks with `progress_get`, `perk_buy {id}` and `perk_reset` (once an hour); the server sends `progress_defs` once, then `progress`, `xp`, `level_up`, `achievement` and `perk_refused`. Records are read and written with `SUPABASE_SECRET` through `progress_load` / `progress_save` (`Supabase/progression.sql`, run once): on sign-in, every 3 minutes, on leaving and before a restart. A player who reconnects within 10 minutes gets the copy in memory. Guests are never saved; without the secret key progress lasts until the player disconnects.

## Prefab instances

`prefabs.js` keeps the prefab instances players place from Create mode's Project window. The prefab itself lives in the player's account (`Supabase/assets.sql` in the Unity project, called by the game directly with the player's sign-in), so this module never sees it. An instance is one placed-store record, cat `prefab`: `kind` is the prefab's asset id, `label` its name, `x`..`sz` the pivot, and `data` lists its objects and what the prefab last gave each one (`v1|<version>|k,cat,id,px,py,pz,qx,qy,qz,qw,sx,sy,sz,hl,hp;...`). The objects themselves are ordinary scripted objects, models, UI signs or other modules' objects, each checked by its own module.

- `prefab_put {id, def, label, data, x, y, z, rx, ry, rz, sx, sy, sz}` adds or changes an instance; `prefab_remove {id}` removes it (its objects stay unless the game removes them too). The server sends `prefab_inst {inst}`, `prefab_gone {id}` and `prefab_error {msg, id}`; instances also come in `placed_world`.
- Placing follows the same rules as scripted objects (the "Everyone can build" switch, staff only on official servers, never guests) and must be near the player; changing or removing needs the instance's owner, the server owner or staff.
- Limits: 40 objects per instance, each within 200 m of the pivot, 7000 characters of data, `PREFABS_PER_PLAYER` (60) and `PREFABS_PER_SERVER` (250), `PREFAB_REACH` (30 m), 4 changes a second. `test-prefabs.js` checks them.

## Materials, paint and images

`materials.js` keeps the materials players put on placed objects from Create mode's Materials tab (`Assets/Studio/Materials` in the game). A material or procedural texture (noise, bricks, tiles, planks, stripes, gradient, checker) is a few dozen bytes of numbers that every game draws the same way, so nothing heavy is sent. Each object gets at most one "look": placed cat `look`, id `k` + the object's id, `kind` = the object's id, `data` = which material sits on which slot plus paint strokes and stamps.

- `look_set {target, data}` and `look_clear {target}` need the object's owner, the server owner or staff, and nobody else holding the object's edit lock. A refused change sends the player the look the server has (`look` or `look_gone`) so their game shows the truth.
- Every material, texture and stroke is decoded and checked byte for byte (the layouts are documented in `MaterialDef.cs` and `MaterialLook.cs`): 16 slots, 64 strokes, 1500 paint points, 12 000 characters per look. Looks whose object was removed are dropped.
- Images: PNG or JPEG only, at most 256 x 256 pixels (read from the file's own header) and 48 KB, uploaded in pieces (`img_upload {up, i, n, part}`, then `img_done {up, id, name}`), stored once per server as cat `tdef` (id `i` + 16 hex of the SHA-256). Adding images follows the building rules (never guests). Limits: `IMAGES_PER_PLAYER` (20), `IMAGES_PER_SERVER` (100), `IMAGE_BYTES_PER_SERVER` (2 500 000).
- Other modules can call `checkMaterial(buffer)` and `checkTexture(text)`, which return `{ ok: true, ... }` or `{ error }`. Tests: `node test-materials.js`.

## Community creations

`hub.js` serves the Community browser over HTTPS next to the socket, because creations are bigger than a socket message. The routes are `GET /hub/list`, `/hub/get/<id>`, `/hub/thumb/<id>`, `/hub/reports` (staff) and `POST /hub/publish`, `/hub/delete`, `/hub/like`, `/hub/report` and `/hub/moderate` (staff). The game sends the player's Supabase token as `authorization: Bearer`. Guests can browse and import only. Everything is stored with the secret key through the `hub_*` functions in `Supabase/community.sql`, so run that file once (after `friends.sql`). Without `SUPABASE_SECRET` the routes answer 503. The server checks each kind's payload (models against the model format, areas and templates for object counts and reach), PNG pictures up to 96 KB of text, one publish per 15 seconds per player and 120 requests a minute per address. SQL checks the hourly, daily and total limits, ranks and report thresholds again. A player server made with **Host a server** carries `template`/`templateName` in the list, and the owner's game builds it through the normal place messages. A player-hosted server can run a template with `HOST_TEMPLATE=<creation id>`. Tests: `node test-hub.js`.

## Imported sounds

`imports.js` keeps sounds players import into Create mode's Project window (models and pictures go through `models.js` and `materials.js`). A sound is mono IMA ADPCM, at most 6 seconds (`[1 version][u16 rate][u32 samples][s16 first sample][byte step index][nibbles]`), stored once per server as placed cat `sdef`, id `s` + 16 hex of its SHA-256, data base64. Emitters and script nodes name it `snd:<id>` (`media.js` checks it exists). It goes up as `snd_upload {up, i, n, part}` pieces and `snd_done {up, id, name}`; the server answers `snd_def {id, name, data}` (to everyone, or only the sender when it already had it) or `snd_error {msg, id}`. Same build rules as scripted objects. A sound nothing in the world names any more (`snd:<id>` in any record) is dropped after `SOUND_UNUSED_MS` (10 minutes) with `snd_gone {id}`, so the caps never fill up for good. Limits: `SOUNDS_PER_PLAYER` (20), `SOUNDS_PER_SERVER` (60), `SOUND_BYTES_PER_SERVER` (2.5 MB). `test-imports.js` checks them.

## Server content: download before joining, import rights

Like Garry's Mod: a game that joins a server first downloads the custom content that server holds (imported 3D models `mdef`, pictures/textures `tdef`, sounds `sdef`), then enters the world (content.js).

- The game sends `cv: 1` in its hello. When it joins (join, create, match, party follow, or a player-hosted server's hello) and passes every check, the server answers `content_manifest {server, name, items, bytes, path, token}` instead of `welcome`.
- The game downloads what it doesn't have over HTTP: `GET /content/<server>/<id>?t=<token>` (raw bytes, Range supported, token valid 30 minutes for that player and server). Ids are the SHA-256 of the bytes, so the game checks every file and caches it on disk across sessions and servers. Then it sends `content_ready {server}` and enters (`welcome`). `content_cancel` gives up.
- `placed_world` leaves out the bytes of everything in that manifest; the game fills them from its cache. Content added while playing still arrives live. Games without `cv` join as before.
- Import rights come from server permissions (perms.js): flags `import.model`, `import.texture`, `import.sound` (or `import` for all three), given by the owner per player, role or everyone with `perm_set` / `perm_role` / `perm_everyone`. Off by default; guests never; official servers staff only (unless `SCRIPTS_OFFICIAL=all`). models.js, materials.js and imports.js check them when new content is created.
- Subscriptions: the game remembers servers a player follows by their key (`key` in the server list: `o:<id>` official, `p:<owner>:<name>` player servers, the placed-store key, so it survives a restart). At launch and on list refreshes it sends `content_subs {keys}` (up to 30, once per `CONTENT_SUBS_GAP_MS`, default 20 s); each running server the player could walk into answers with its manifest and a download token in `content_subs {items}`, and the game downloads what it lacks in the background. Password and invite-only servers answer only their owner and staff; servers that aren't running answer `online: false`.
- Only those three data formats exist, each checked byte by byte by models.js, materials.js and imports.js. There is no way to upload code, DLLs or script files; player scripts are node graphs from the whitelisted node list (scripts.js).
- Env: `CONTENT_PENDING_MS` (how long a join waits for the download, default 15 minutes).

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

## Emotes

The game's emote wheel sends `{t:"emote", e:"dance", l:true}` when a player starts a procedural emote (dance, sit, cheer...) and `e:""` when it stops. The server relays `{t:"emote", id, netId, e}` to the world, keeps a looping one (`l:true`) per player and sends it to whoever enters later. Ids are short lowercase words (`[a-z0-9_]{1,16}`), so new emotes need no server change; at most one message every 200 ms per player. Wave, hands up and point travel in the movement state as before. `node test-emote.js` checks it.

## Maps

Every server has a map type: `city` (the Courtyard in the endless city, the default), `flat` (endless flat green ground) or `voxel` (diggable voxel land). The game picks its world from `map` in `welcome`; the server list rows carry it too. A player sets it when making a server (`{ t: "create", ..., map: "flat" }`); it doesn't change afterwards. Official servers take theirs from `OFFICIAL_MAPS` (`Courtyard=city,Green flats=flat`; list the server in `OFFICIAL_SERVERS` too), a player-hosted server from `HOST_MAP`. Unknown values fall back to `city`. Game side: `Assets/Studio/World/StudioMapType.cs`.

## Shared door sensors and local testing

A stationary Plate can keep a standard Door open while occupied. Connect Player enters to Hold door open and set an enabled Box Collider trigger. The server checks build and script rights, ownership, claims, trigger size and target behavior. It combines all active inputs to a door every 100 ms, releases absent players and sends the current result on join. There are at most 64 sensor sources per room. Updated clients use comp_live.sensors to discover support and comp_door to apply changes. Private drafts and local Create playtests are excluded.

Run `node test-multiplayer-lab.js --players=8 --delay=180 --skip=35 --width=3.5 --depth=4.2` for a temporary local room. Two WebSocket players move and the rest observe. The script accepts 2–8 clients, 0–350 ms per outgoing message, 0–50% omitted intermediate movement samples and plate dimensions of 0.5–6 m. Every output line is a JSON record. A failed check exits nonzero. The server and stand-in account provider bind to loopback on OS-assigned ports. No game credentials or public endpoint are needed.

## Optional purchase receipts

This release keeps paid blueprint transactions disabled by default. The Unity project's Supabase/blueprint-purchases.sql is a separate migration for a single authoritative world host. Review it after gameplay.sql and placed.sql. Upgrade all player-state writers to preserve the _houseCommit marker first. Verify service permissions, replay, refusal, cancellation and recovery in a staging database. Only then set ATOMIC_BLUEPRINTS=1 with SUPABASE_URL and SUPABASE_SECRET on the main host. Dedicated hosts retain their existing storage path. A successful receipt covers both the inventory debit and the inserted pieces. If a result is uncertain, recovery checks the receipt before allowing another save. To disable new transactions, turn off the flag while keeping the marker guard and receipts in place.

## Enabling Steam account linking

1. Apply [steam-links.sql](../Supabase/steam-links.sql) to the existing Supabase Auth project before deploying this server. For a server-only checkout, copy the matching migration from the Unity project. Only the server role can execute the link functions. Clients have no table access. An account and a Steam ID can each have only one active link.
2. In the server environment set `STEAM_APP_ID=909740` for OpenWorld and `STEAM_PLAYTEST_APP_ID=5930730` for Playtest. Either ID can be omitted to support only the other app. Use a publisher `STEAM_WEB_API_KEY` scoped for the enabled apps, `SUPABASE_URL` over HTTPS, `SUPABASE_KEY` and one of the two server configurations below. Keep `STEAM_IDENTITY` equal to the game's `openworld`. Optional `STEAM_REFUSE_BANNED=1` rejects tickets flagged by Valve. Never put publisher or admin keys in Unity.
3. Run `node test-steam.js` for local mock tests. After a coordinated server and client rollout, verify `GET /auth/steam/status?appId=5930730` and the full game ID. The response includes `enabled`, `linking` and `linked`. A bearer token checks whether the signed-in OpenWorld account has any link. Public status reports only configuration and database availability. Test a real ticket separately for each app.
4. The client sends a fresh Steam web ticket and numeric `appId` to `POST /auth/steam/link` with a Supabase bearer token. `POST /auth/steam` takes a new ticket and app ID and returns a session only for the previously linked account. The server uses Supabase's existing-user-only recovery link API and immediately verifies its code privately. No email is sent. The server declines Steam sign-in if another email or reset code is pending. The SQL guard uses 24 hours, so adjust it if your code lifetime is longer. A separate reset request arriving between lookup and token generation can race Supabase. Request a fresh reset email if necessary. An interrupted exchange can also leave a pending code. Normal password sign-in remains available.
5. Older sign-in clients without an app ID can use only the primary ID after linking. Require updated clients to link before testing both apps. The previous synthetic Steam accounts and their saves are untouched. Review any legacy users separately before rollout and retain the old `STEAM_LINK_SECRET` for rollback. The new routes never use it. To disable the new feature, unset the Steam publisher key. Email and guest access remain available.


### Supabase configuration

- Hosted OpenWorld uses a dedicated STEAM_ACCOUNT_TOKEN on Render. Generate 32 secure random bytes as 64 lowercase hex characters. Use the SHA-256 hex digest of that text in place of the marker in supabase/steam-edge.js at deploy time. Deploy the entrypoint as openworld-steam with steamaccounts.js at its parent. This function authenticates the dedicated server token itself, so gateway JWT validation must be off. Redeploy the function and update Render together on rotation. Only the function uses Supabase's built-in service key. Never check in a token or a publisher key.
- For a separately hosted server with local account handling, omit the edge token and provide SUPABASE_SECRET in the server environment only. Never share official credentials with community servers.
- Ticket verification checks the ticket holder's active license for the requested edition using Valve's CheckAppOwnership. A valid temporary license counts. An unavailable ownership response cannot create links or issue sessions. Email and guest sign-in remain separate.
- Updated clients verify a saved sign-in before connecting via POST /auth/steam/verify with a bearer session and a fresh ticket. This returns a match flag only. During the 1.0.3 compatibility window the relay still accepts legacy clients. Require verified sessions on the relay when publishing the replacement client.

## Multiplayer revision 4

Run the test script in package.json with Node 20 or later. The room lab uses its own loopback sign-in service. Keep real tokens out of these checks.

- `node test-multiplayer-lab.js --load --players=24` verifies final positions and a single jump per observer. Add `--spread` to exercise the 80 metre distance threshold and check that fewer reports are delivered.
- `node test-multiplayer-lab.js --gear --players=2 --delay=60` covers hardware purchases, held tool visibility, single-owner pickup, preserved wear and one shared snowball impact. `node test-grenades.js` adds wall, damage, shield and PvP checks.
- `node test-motion-stream.js` and `node test-fair-play.js` check congestion, movement history and solid build wall intersections. The world simulator has no general terrain or imported mesh collider data. Monitor the motion counters in the health response for process totals and viewers with queued samples.
- `node test-apparel-trades.js` checks the save queue and disconnect flow with an in-memory adapter. Set PG_MODULE to the absolute path of a local PGlite ESM entry point to also exercise the migration and stale writer protection in a fresh disposable database.

### Optional paired apparel persistence

The server defaults to the existing save path. Before enabling paired commits, back up the database and update every writer to preserve the _tradeCommit marker. Apply migrations/apparel-trades.sql after Supabase/gameplay.sql. Verify the service role RPC on a staging database and set ATOMIC_TRADES=1 with the existing server Supabase URL and service secret. Keep those credentials out of Unity. Confirm the health response reports atomicTrades enabled and perform a two-account exchange followed by reconnects. The receipt table and revision trigger must remain in place for existing marked saves. Retain a marker-aware server during rollback. A database conflict or an inconclusive acknowledgement causes the game to reload the two inventories on reconnect. Temporary Creative packs remain session-local.

#### Restricted trade server
On the official server with the existing Community gateway, apply apparel-trades.sql followed by apparel-delegated.sql after community.sql. Use ATOMIC_TRADES=delegated. Keep COMMUNITY_GATE on the server. No Supabase admin key is needed. The startup probe calls apparel_ready through the gateway and fails startup if the guard or grants are missing. A trade also requires the original proposer's valid account token. Anonymous users cannot submit a trade. Keep both migrations installed and preserve _tradeCommit in every writer during rollback. Leave the setting unset for player-hosted servers.

## Playtest 1.0.23

The welcome message includes the account's saved phone number, the line price, npcSearch and fireworks. Phone lines cost 10 in-game coins and require a carried handset in a normal room. Calls and mobile whispers require lines on both accounts. General chat and proximity voice stay independent. Check test-phone.js, test-phones.js and test-voice.js.

Fireworks use registry 606. The client places a single item. A nearby ignition request spends the placed item once before broadcasting the pattern at the stored location. A dropped phone does not transfer its line. NPC searches use the same ground item ledger.

The vehicle update includes headlights, machine and wheelbarrow state. Dedicated servers leave newer terrain operations disabled by default. Enable VOXEL_EARTHWORKS, VOXEL_SQUARE_CUTS and VOXEL_PRESSURE_STROKES only in rooms with compatible clients. Older players cannot replay terrain logs with the new operations. Run test-voxel.js, test-earthmoving.js and test-vehicles.js before enabling them.
