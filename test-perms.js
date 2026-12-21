// Checks for server permissions (perms.js) and world edits (worldedit.js).
import { createPlaced } from "./placed.js";
import { createPerms, allows } from "./perms.js";
import { createWorldEdit, cellOf } from "./worldedit.js";

let failed = 0;
const assert = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

const said = new Map();   // user -> messages
const sent = [];
const ws = (user) => ({ user });
const send = (w, m) => { if (!said.has(w.user)) said.set(w.user, []); said.get(w.user).push(m); };
const broadcast = (world, m) => { sent.push(m); for (const p of world.players.values()) send(p.ws, m); };
const last = (user, t) => [...(said.get(user) || [])].reverse().find((m) => !t || m.t === t);
const notices = [];
const left = [];

const placed = createPlaced({ secretCall: null, send, broadcast });
const RANK = { owner: 3, admin: 2, moderator: 1 };
const rank = (c) => RANK[c?.role] || 0;
const world = { id: "w1", name: "Pine grove", owner: "own", ownerName: "Olive", creator: "own", official: false,
                players: new Map(), banned: new Set() };
const servers = new Map([["w1", world]]);
const perms = createPerms({ placed, send, broadcast, rank, outranks: (a, b) => rank(a) > rank(b), servers,
                            notice: (u, msg) => notices.push({ u, msg }),
                            leaveServer: (c, why) => { world.players.delete(c.id); c.room = null; left.push({ c, why }); } });
const edits = createWorldEdit({ servers, send, broadcast, placed, allows });
await placed.ready(world);

const player = (id, user, name, more = {}) => {
  const c = { id, user, name, room: "w1", ws: ws(user), state: { x: 0, y: 0, z: 0 }, ...more };
  world.players.set(id, c);
  return c;
};
const own = player("1", "own", "Olive");
const ann = player("2", "ann", "Ann");
const bob = player("3", "bob", "Bob");
const guest = player("4", "gst", "Guest", { guest: true });
const mod = player("5", "mod", "Mo", { role: "moderator" });
const say = (c, m) => perms.handle(c, world, m);

// ---- defaults ----
assert(perms.has(own, world, "world") && perms.has(own, world, "manage") && perms.has(own, world, "import.sound"), "the owner may do everything");
assert(perms.has(ann, world, "build") && perms.has(ann, world, "scripts"), "everyone builds and scripts by default, like before");
assert(!perms.has(ann, world, "world") && !perms.has(ann, world, "edit") && !perms.has(ann, world, "import.model") && !perms.has(ann, world, "kick"), "but nothing else by default");
assert(!perms.has(guest, world, "build"), "guests get nothing");
assert(perms.has(mod, world, "world"), "staff may do everything");
world.owner = "ann";   // the owner left; Ann looks after the server now
assert(perms.has(own, world, "manage") && perms.has(ann, world, "manage"), "the player who made the server keeps everything after ownership passes on");
world.owner = "own";
assert(allows(world, ann, "build") && !allows(world, ann, "world"), "modules ask through allows()");

// ---- the table each player sees ----
perms.entered(own, world);
await new Promise((r) => setTimeout(r, 5));
const v = last("own", "perms");
assert(v && v.owner && v.manage && Array.isArray(v.users) && v.users.some((u) => u.user === "ann" && u.online), "the owner gets the permissions table with online players");
perms.entered(ann, world);
await new Promise((r) => setTimeout(r, 5));
const va = last("ann", "perms");
assert(va && !va.manage && !va.users && va.mine.includes("build"), "a player only sees what they may do");

// ---- granting ----
say(ann, { t: "perm_set", user: "bob", flag: "world", on: true });
assert(last("ann", "perm_error") && !perms.has(bob, world, "world"), "a player can't hand out permissions");
say(own, { t: "perm_set", user: "ann", flag: "world", on: true });
assert(perms.has(ann, world, "world") && last("ann", "perms").mine.includes("world"), "the owner gives Ann world editing and she hears it");
assert(notices.some((n) => n.u === "ann" && /world/.test(n.msg)), "Ann is told");
say(own, { t: "perm_set", user: "ann", flag: "import", on: true });
assert(["import.model", "import.texture", "import.sound"].every((f) => perms.has(ann, world, f)) && perms.has(ann, world, "import"), "import grants all three kinds");
say(own, { t: "perm_set", user: "ann", flag: "import.sound", on: false });
assert(!perms.has(ann, world, "import.sound") && perms.has(ann, world, "import.model"), "one kind can be taken back");
say(own, { t: "perm_role", user: "bob", role: "moderator" });
assert(perms.has(bob, world, "kick") && perms.has(bob, world, "edit") && !perms.has(bob, world, "manage"), "role presets set several flags");
say(own, { t: "perm_set", user: "own", flag: "world", on: false });
assert(perms.has(own, world, "world"), "the owner's own permissions can't be taken away");
say(own, { t: "perm_role", user: "ann", role: "admin" });
assert(perms.has(ann, world, "manage"), "the owner can make an admin");
say(ann, { t: "perm_set", user: "bob", flag: "manage", on: true });
assert(!perms.has(bob, world, "manage") && /owner/.test(last("ann", "perm_error").msg), "only the owner gives out manage");
say(ann, { t: "perm_set", user: "bob", flag: "terrain", on: true });
assert(perms.has(bob, world, "terrain"), "an admin gives out other permissions");
say(bob, { t: "perm_role", user: "ann", role: "player" });
assert(perms.has(ann, world, "manage"), "a moderator can't demote an admin");

// ---- everyone ----
say(own, { t: "perm_everyone", flag: "build", on: false });
assert(!perms.has(guest, world, "build") && placed.meta(world, "scripts.everyone") === false, "turning off build for everyone flips the old scripts switch too");
const carl = player("6", "carl", "Carl");
assert(!perms.has(carl, world, "build"), "a new player can't build then");
say(own, { t: "perm_everyone", flag: "import.sound", on: true });
assert(perms.has(carl, world, "import.sound") && !perms.has(carl, world, "import.model"), "the owner can let everyone add sounds");
say(own, { t: "perm_everyone", flag: "kick", on: true });
assert(!perms.has(carl, world, "kick"), "kick can never be given to everyone");
say(own, { t: "perm_everyone", flag: "build", on: true });

// ---- kick and ban ----
say(carl, { t: "perm_kick", id: "3" });
assert(world.players.has("3") && last("carl", "perm_error"), "a player can't kick");
say(bob, { t: "perm_kick", id: "1" });
assert(world.players.has("1"), "nobody kicks the owner");
say(bob, { t: "perm_kick", id: "2" });
assert(world.players.has("2"), "a moderator can't kick an admin");
say(bob, { t: "perm_kick", id: "6" });
assert(!world.players.has("6") && left.at(-1).c === carl, "a moderator kicks a player");
assert(!perms.banned(world, "carl"), "a kick is not a ban");
world.players.set("6", carl); carl.room = "w1";
say(own, { t: "perm_kick", id: "6", ban: true, minutes: 0, reason: "griefing" });
assert(!world.players.has("6") && perms.banned(world, "carl") && /griefing/.test(left.at(-1).why), "the owner bans Carl for good");
assert(last("own", "perms").bans.some((b) => b.user === "carl" && b.reason === "griefing"), "bans show in the owner's table");
say(own, { t: "perm_kick", user: "dave", name: "Dave", ban: true, minutes: 30 });
assert(perms.banned(world, "dave"), "an offline player can be banned by id");
say(own, { t: "perm_unban", user: "carl" });
assert(!perms.banned(world, "carl"), "and unbanned");
say(mod, { t: "perm_kick", id: "1" });
assert(world.players.has("1"), "not even staff can kick the owner from their own server");

// ---- world edits ----
assert(cellOf("w:3_-2/b4")?.x === 3 && cellOf("w:3_-2/b4")?.z === -2 && cellOf("w:0_0/n0a1b2c3d")?.added && cellOf("w:court/0011aabb")?.court, "world edit ids name their cell");
assert(!cellOf("w:3_-2/../x") && !cellOf("w:court/../../etc") && !cellOf("t00000000"), "malformed ids are refused");
const we = (c, m) => edits.handle(c, { t: "world_edit", ...m });
we(carl.room ? carl : guest, { id: "w:0_0/b1", op: "del" });
assert(!placed.get(world, "w:0_0/b1"), "a player without world permission can't edit the world");
const dan = player("7", "dan", "Dan");
we(dan, { id: "w:0_0/b1", op: "move", x: 10, y: 0, z: 5 });
assert(last("dan", "world_error") && !placed.get(world, "w:0_0/b1"), "and is told");
we(own, { id: "w:0_0/b1", op: "move", x: 10, y: 0, z: 5, ry: 90, sx: 2, sy: 1000, label: "Shop" });
const r1 = placed.get(world, "w:0_0/b1");
assert(r1?.cat === "wedit" && r1.kind === "move" && r1.x === 10 && r1.ry === 90 && r1.sx === 2 && r1.sy === 1000, "the owner moves, turns and resizes a building");
assert(sent.at(-1)?.t === "world_edit" && sent.at(-1).edit.id === "w:0_0/b1", "everyone hears it");
we(own, { id: "w:0_0/b1", op: "move", x: 500, y: 0, z: 5 });
assert(placed.get(world, "w:0_0/b1").x === 10, "moving it far from its cell is refused");
we(own, { id: "w:0_0/b1", op: "move", x: 10, y: 0, z: 5, sx: 1001 });
assert(placed.get(world, "w:0_0/b1").sx === 2, "world edits above 1000 are refused");
we(ann, { id: "w:1_0/t3", op: "del" });
assert(placed.get(world, "w:1_0/t3")?.kind === "del", "an admin deletes a tree");
we(ann, { id: "w:1_0/n00ff00ff", op: "add", x: 70, y: 0.1, z: 3, data: { kind: "Bench" } });
assert(placed.get(world, "w:1_0/n00ff00ff")?.kind === "add" && JSON.parse(placed.get(world, "w:1_0/n00ff00ff").data).kind === "Bench", "and adds a bench");
we(ann, { id: "w:1_0/n00ff00ff", op: "move", x: 71, y: 0.1, z: 3 });
assert(placed.get(world, "w:1_0/n00ff00ff")?.kind === "add" && placed.get(world, "w:1_0/n00ff00ff").x === 71, "moving an added object keeps it an add");
we(ann, { id: "w:1_0/n00ff0000", op: "add", x: 70, y: 0, z: 3, data: { kind: "Rocket" } });
assert(!placed.get(world, "w:1_0/n00ff0000"), "unknown kinds can't be added");
we(ann, { id: "w:1_0/b2", op: "add", x: 70, y: 0, z: 3, data: { kind: "Bench" } });
assert(!placed.get(world, "w:1_0/b2"), "a generated id can't be used for an add");
we(ann, { id: "w:1_0/n00ff00ff", op: "del" });
assert(!placed.get(world, "w:1_0/n00ff00ff") && sent.at(-1)?.t === "world_reset", "deleting an added object removes it entirely");
we(own, { id: "w:court/0011aabb", op: "move", x: 3, y: 0, z: 4 });
assert(placed.get(world, "w:court/0011aabb")?.kind === "move", "Courtyard objects can be moved");
we(ann, { id: "w:0_0/b7", op: "add", x: 0, y: 0, z: 0, data: { kind: "Building", type: "Cafe", w: 99 } });
we(ann, { id: "w:0_0/n12345678", op: "add", x: 0, y: 0, z: 0, data: { kind: "Building", type: "Cafe", w: 99 } });
assert(JSON.parse(placed.get(world, "w:0_0/n12345678").data).w === 8 && JSON.parse(placed.get(world, "w:0_0/n12345678").data).type === "Cafe", "building sizes are kept within limits");

// locks: Bob (no world permission) can't lock; Ann can; Olive then can't edit what Ann holds
placed.handle(bob, world, { t: "placed_lock", id: "w:0_0/b1", on: true });
assert(!placed.lockedFor(world, "w:0_0/b1", own), "players without world permission can't lock city objects");
placed.handle(ann, world, { t: "placed_lock", id: "w:2_2/b0", on: true });
assert(placed.lockedFor(world, "w:2_2/b0", own)?.user === "ann", "city objects can be locked before they have a record");
we(own, { id: "w:2_2/b0", op: "del" });
assert(!placed.get(world, "w:2_2/b0") && /Ann/.test(last("own", "world_error").msg), "nobody else edits what Ann is editing");
placed.handle(ann, world, { t: "placed_lock", id: "w:2_2/b0", on: false });

edits.handle(own, { t: "world_reset", id: "w:0_0/b1" });
assert(!placed.get(world, "w:0_0/b1") && sent.at(-1).ids.includes("w:0_0/b1"), "a building can be put back how it was");
edits.handle(own, { t: "world_reset_cell", cell: "1_0" });
assert(!placed.get(world, "w:1_0/t3"), "a whole cell can be put back");
edits.handle(bob, { t: "world_reset_all" });
assert(placed.get(world, "w:court/0011aabb"), "only managers put the whole world back");
edits.handle(own, { t: "world_reset_all" });
assert(placed.list(world, "wedit").length === 0, "the owner puts the whole world back");

// a banned player is turned away on enter
const eve = player("8", "eve", "Eve");
say(own, { t: "perm_kick", id: "8", ban: true });
world.players.set("8", eve); eve.room = "w1";
perms.entered(eve, world);
await new Promise((r) => setTimeout(r, 5));
assert(!world.players.has("8"), "a banned player who slips in is sent away");

// official servers
const off = { id: "o1", name: "Courtyard", owner: null, official: true, players: new Map(), banned: new Set() };
assert(!perms.has(ann, off, "world") && !perms.has(ann, off, "build") && perms.has(mod, off, "world"), "official servers: staff only");

placed.flushAll();
console.log(failed ? `${failed} permission checks FAILED` : "all permission checks passed");
process.exit(failed ? 1 : 0);
