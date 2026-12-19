// Checks for per-object art style looks (looks.js).
import { createPlaced } from "./placed.js";
import { allows } from "./perms.js";
import { createLooks, cleanLook } from "./looks.js";

let failed = 0;
const assert = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

const said = new Map();
const send = (w, m) => { if (!said.has(w.user)) said.set(w.user, []); said.get(w.user).push(m); };
const broadcast = (world, m) => { for (const p of world.players.values()) send(p.ws, m); };
const last = (user, t) => [...(said.get(user) || [])].reverse().find((m) => !t || m.t === t);

const placed = createPlaced({ secretCall: null, send, broadcast });
const world = { id: "w1", name: "Pine grove", owner: "own", official: false, players: new Map(), banned: new Set() };
const servers = new Map([["w1", world]]);
const looks = createLooks({ servers, send, broadcast, placed, allows });
await placed.ready(world);

const player = (id, user, name, more = {}) => {
  const c = { id, user, name, room: "w1", ws: { user }, ...more };
  world.players.set(id, c);
  return c;
};
const own = player("1", "own", "Olive");
const ann = player("2", "ann", "Ann");
const bob = player("3", "bob", "Bob");
const guest = player("4", "gst", "Guest", { guest: true });

placed.put(world, { id: "m1234abcd", cat: "model", kind: "model", owner: "ann", ownerName: "Ann", label: "Crate", data: "{}" });
placed.put(world, { id: "t9999aaaa", cat: "script", kind: "Block", owner: "own", ownerName: "Olive", label: "Door", data: "{}" });

// ---- cleaning ----
assert(cleanLook({ l: 0, a: 1, s: 0, o: 0, h: 1, p: 0 }) === null, "an all-default look is nothing to store");
const c1 = cleanLook({ l: 1, a: 7, s: 9, o: 1, h: -3, p: .333, extra: "x" });
assert(c1 && c1.a === 1 && c1.s === 0 && c1.h === 0 && c1.p === .33 && !("extra" in c1), "numbers are clamped and unknown fields dropped");
assert(cleanLook("not json") === null && cleanLook(null) === null, "bad input stores nothing");

// ---- setting ----
looks.handle(ann, { t: "obj_look_set", id: "m1234abcd", look: { l: 1, s: 1, o: 1, h: .5 } });
const rec = placed.get(world, "lk:m1234abcd");
assert(rec && rec.cat === "look" && JSON.parse(rec.data).s === 1, "the owner sets a look and it is stored as cat look");
assert(last("bob", "obj_look")?.id === "m1234abcd" && JSON.parse(last("bob", "obj_look").data).o === 1, "everyone in the server hears it");

looks.handle(bob, { t: "obj_look_set", id: "m1234abcd", look: { l: 2 } });
assert(last("bob", "obj_look_error") && JSON.parse(placed.get(world, "lk:m1234abcd").data).l === 1, "someone else can't change it");
looks.handle(guest, { t: "obj_look_set", id: "m1234abcd", look: { l: 2 } });
assert(!!last("gst", "obj_look_error"), "guests can't either");
looks.handle(own, { t: "obj_look_set", id: "m1234abcd", look: { l: 2, a: .5 } });
assert(JSON.parse(placed.get(world, "lk:m1234abcd").data).l === 2, "the server owner (edit permission) can");

looks.handle(ann, { t: "obj_look_set", id: "nope", look: { l: 1 } });
assert(last("ann", "obj_look_error")?.id === "nope", "unknown objects are refused");
looks.handle(ann, { t: "obj_look_set", id: "lk:m1234abcd", look: { l: 1 } });
assert(last("ann", "obj_look_error")?.id === "lk:m1234abcd", "looks can't be given looks");

// ---- locks ----
placed.handle(own, world, { t: "placed_lock", id: "t9999aaaa", on: true });
looks.handle(own, { t: "obj_look_set", id: "t9999aaaa", look: { s: 2 } });
assert(!!placed.get(world, "lk:t9999aaaa"), "the editor holding the lock can change the look");

// ---- clearing ----
looks.handle(ann, { t: "obj_look_set", id: "m1234abcd", clear: true });
assert(!placed.get(world, "lk:m1234abcd") && last("bob", "obj_look")?.data === "", "clear removes it and tells everyone");
looks.handle(own, { t: "obj_look_set", id: "t9999aaaa", look: { l: 0, a: 1, s: 0, o: 0, h: 1, p: 0 } });
assert(!placed.get(world, "lk:t9999aaaa"), "setting it back to all defaults removes it too");

// ---- follows its object ----
looks.handle(ann, { t: "obj_look_set", id: "m1234abcd", look: { s: 2 } });
placed.drop(world, "m1234abcd");
assert(!placed.get(world, "lk:m1234abcd") && last("bob", "obj_look")?.id === "m1234abcd" && last("bob", "obj_look").data === "", "deleting the object deletes its look");

// ---- joiners get looks with placed_world ----
placed.put(world, { id: "m5555bbbb", cat: "model", kind: "model", owner: "ann", label: "Box", data: "{}" });
looks.handle(ann, { t: "obj_look_set", id: "m5555bbbb", look: { o: 1 } });
const dan = player("6", "dan", "Dan");
placed.snapshot(dan, world);
const snap = last("dan", "placed_world");
assert(snap && snap.items.some((r) => r.id === "lk:m5555bbbb" && r.cat === "look"), "a player who joins gets the looks in placed_world");

// ---- rate limit ----
let refused = 0;
for (let i = 0; i < 40; i++) { said.set("ann", []); looks.handle(ann, { t: "obj_look_set", id: "m5555bbbb", look: { h: (i % 10) / 10 } }); if (last("ann", "obj_look_error")) refused++; }
assert(refused > 0, "a flood of changes is slowed down");

console.log(failed ? `\n${failed} check(s) failed` : "\nAll look checks passed.");
process.exit(failed ? 1 : 0);
