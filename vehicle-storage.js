// Vehicle contents are private. Only the owner of a live inventory request
// and other players currently looking in that compartment receive the grid.
import { createHash } from "node:crypto";
import { validShelfGrid } from "./shelf-storage.js";
import { itemId, wireOf } from "./odhash.js";

// InventoryVehicle.NewVehicleBox, StudioVehicleAccess.RearZ and the front
// seat in the Unity rig. Each entry is width, height, rear Z, driver Z.
const STORAGE = [
  [6,4,-2,-.12], [8,6,-2.6,-.18], null, [8,8,-2.5,.45], [6,4,-2.45,0], null, null,
  [8,12,-3.3,-.18], [8,10,-3.3,-.18], [6,9,-3.3,-.18], [8,12,-3.3,-.18],
  [6,6,-2.3,-.12], [6,6,-2.3,-.12], [8,7,-2.5,.45], [8,6,-2.5,.45],
  [6,4,-4.1,-.18], [8,12,-6.65,-.18], [8,16,-5.9,-.18], [6,4,-4.1,-.18],
  null, [6,6,-2.3,-.12], [8,10,-3.3,-.18],
  [6,4,-2,-.12], [6,4,-2,-.12], [6,6,-2.3,-.12],
  ...Array(14).fill([6,4,-2,-.12]), ...Array(6).fill([6,6,-2.3,-.12])
];
const bounded = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
const MAX_REV = 2147483647;

// Placed.meta prefixes "m:" and the placed store already scopes the key by
// world. Hash the tuple so even a 40-character vehicle ID fits unchanged.
function storageKey(world, v, part) {
  const tuple = JSON.stringify([world.map || "city", world.seed ?? 0, v.id, v.k, part]);
  return "veh:" + createHash("sha256").update(tuple).digest("hex").slice(0,32);
}

function cleanGrid(raw, k, part) {
  const [width,height] = part === 0 ? STORAGE[k] : [part === 3 ? 6 : part === 1 ? 4 : 3, 3];
  if (!Array.isArray(raw) || raw.length > width*height) return null;
  const items = [];
  for (const input of raw) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        (input.inner != null && (!Array.isArray(input.inner) || input.inner.length)) ||
        (input.h != null && typeof input.h !== "string") ||
        (input.id !== undefined && !Number.isInteger(input.id))) return null;
    const id = itemId(input);
    if (!id || id === 16 || id === 46 || id === 47 || id === 65) return null;
    const {a=1, x=0, y=0, r=false, wear=0, loaded=0} = input;
    const gun = (id>=24 && id<=27) || (id>=53 && id<=64);
    const tool = gun || (id>=21 && id<=23) || (id>=83 && id<=85) || [7,8,10,40].includes(id);
    if (!bounded(a,10000) || !a || !bounded(x,width-1) || !bounded(y,height-1) ||
        typeof r !== "boolean" || !bounded(wear,tool ? 10000 : 0) ||
        !bounded(loaded,gun ? 32 : 0)) return null;
    const paint = bounded(input.camo,3) && input.camo>0 ? {camo:input.camo} : {};
    items.push({id,h:wireOf(id),a,x,y,r,wear,loaded,...paint});
  }
  return validShelfGrid(raw,items,width,height) ? items : null;
}

// Inverse rotation of the player offset into the car's local axes. This
// follows sloping roads too. Known cars always use their server pose.
function atOpening(p, v, part) {
  const [,,rear,driver] = STORAGE[v.k];
  const x=p.x-v.x, y=p.y-v.y, z=p.z-v.z;
  const {qx:a,qy:b,qz:c,qw:d} = v;
  const tx=2*(c*y-b*z), ty=2*(a*z-c*x), tz=2*(b*x-a*y);
  const side = Math.abs(x+d*tx+c*ty-b*tz);
  const height = Math.abs(y+d*ty+a*tz-c*tx);
  const along = z+d*tz+b*tx-a*ty;
  if (!(height<1.35)) return false;
  return part === 0 ? side<1.3 && along<rear+.23 && along>rear-1.85 :
    side>.54 && side<1.95 && along>driver-.56 && along<driver+.94;
}

function active(c, world) {
  return world?.placedLoaded && !world.draft && world.players?.get(c.id) === c &&
    c.user && !c.guest && !String(c.token).startsWith("guest:") &&
    (c.playerLoad === undefined || (c.playerLoad === "ready" && c.playerOwner === c.user)) &&
    !c.replaced && !c.draft && !c.draftJoining && !c.blueprintBusy &&
    c.hp > 0 && c.state && [c.state.x,c.state.y,c.state.z].every(Number.isFinite);
}

export function createVehicleStorage({servers,placed,send,transferCargo,broadcast}, {idOf,vehicleKind,stateOf,mayRide,discover}) {
  // One grid at a time. Binding to the actual objects prevents a reconnect,
  // replacement vehicle or server transition from inheriting an old open.
  const views = new WeakMap();
  const close = c => views.delete(c);

  function allowed(c, world, v, part) {
    if (!active(c,world) || !mayRide(c,world,v) || placed.lockedFor?.(world,v.id,null) ||
        !(Math.hypot(v.vx,v.vy,v.vz) <= .5)) return false;
    if (c.vehicle) {
      const frontSeats = v.seats.length === 3 ? 3 : 2;
      return (part === 1 || part === 2) && c.vehicle === v.id && bounded(c.seat,frontSeats-1) && v.seats[c.seat] === c.id;
    }
    return !v.seats[0] && atOpening(c.state,v,part);
  }

  function read(world, v, part, key) {
    const record = placed.meta(world,key);
    // Never replace an unreadable save with an empty compartment.
    if (record === undefined && !placed.get?.(world,"m:"+key)) return {rev:0,items:[]};
    if (!record || !bounded(record.rev,MAX_REV)) return null;
    const items = cleanGrid(record.items,v.k,part);
    return items ? {rev:record.rev,items} : null;
  }

  function hasContents(world, v) {
    if (!placed?.meta || !STORAGE[v.k]) return false;
    return [0,1,2,3].some(part => {
      const state = read(world,v,part,storageKey(world,v,part));
      return !state || state.items.length > 0;
    });
  }

  function handle(c,m) {
    const world = servers.get(c.room);
    const id = idOf(m), k = vehicleKind(m.k), part = bounded(m.part,3) ? m.part : -1;
    const req = bounded(m.req,MAX_REV) ? m.req : 0, op = m.op;
    const view = views.get(c);
    if (op === "close") {
      if (view && view.v.id === id && view.v.k === k && view.part === part) close(c);
      return;
    }
    if (op !== "open" && op !== "set") return;
    if (op === "open") close(c);
    const reply = (reason, state) => send(c.ws, {t:"veh_storage",op,id,k,part,req,
      rev:state?.rev ?? 0,items:state?.items ?? [],ok:!reason,reason});
    const deny = () => {
      close(c);
      reply("Vehicle storage unavailable. Park and move to the compartment.");
    };
    if (!req || !id || !STORAGE[k] || part < 0 || ([22,25,26].includes(k) && part===3) || !placed?.meta || !active(c,world)) return deny();
    let v = stateOf(world).get(id);
    if (!v && op === "open" && !c.vehicle) {
      // First sighting of a street vehicle. Check the actual opening before
      // reserving a slot, including long flatbeds whose rear is over 6 m away.
      if (![m.x,m.y,m.z].every(n => Number.isFinite(n) && Math.abs(n)<=5000) ||
          !Number.isFinite(m.ry) || Math.abs(m.ry)>100000 || placed.get?.(world,id)) return deny();
      const angle = m.ry*Math.PI/360;
      if (!atOpening(c.state,{...m,qx:0,qy:Math.sin(angle),qz:0,qw:Math.cos(angle)},part)) return deny();
      v = discover(world,id,m);
    }
    if (!v || v.k !== k || !allowed(c,world,v,part)) return deny();
    const key = storageKey(world,v,part);
    if (op === "set" && (!view || view.world !== world || view.v !== v || view.key !== key || view.user !== c.user))
      return deny();
    const current = read(world,v,part,key);
    if (!current) return deny();
    if (op === "open") {
      views.set(c,{world,v,key,part,user:c.user});
      return reply("",current);
    }
    // Accept an exact retry of the last acknowledged update only. A changed
    // request or old revision cannot transfer any items a second time.
    const signature = JSON.stringify([m.rev,m.items,m.data]);
    if (view.req === req) {
      if (view.signature === signature && current.rev === view.rev) return reply("",current);
      return reply("Storage request changed.",current);
    }
    if (m.rev !== current.rev || current.rev === MAX_REV) return reply("Storage changed. Try again.",current);
    const items = cleanGrid(m.items,k,part);
    if (!items) return reply("Check item sizes and slots.",current);
    if (transferCargo?.(c,current.items,items,m.data) !== true)
      return reply("The transfer could not be verified.",current);
    const next = {rev:current.rev+1,items};
    placed.meta(world,key,next);
    if (part===3) broadcast?.(world,{t:"veh_systems",id:v.id,op:"rack",rack:display(items)});
    Object.assign(view,{req,signature,rev:next.rev});
    reply("",next);
    for (const other of world.players.values()) {
      if (other === c) continue;
      const watching = views.get(other);
      if (!watching || watching.world !== world || watching.v !== v || watching.key !== key) continue;
      if (watching.user !== other.user || !allowed(other,world,v,part)) { close(other); continue; }
      send(other.ws,{t:"veh_storage",op:"sync",id,k,part,req:0,...next,ok:true,reason:""});
    }
  }

  // Observers get only the models visible on the deck, no inventory data.
  const display=items=>items.map(({id,x,y,r})=>({id,x,y,r}));
  function roof(world,v) {
    if (!placed?.meta || !STORAGE[v.k] || [22,25,26].includes(v.k) || !world.placedLoaded) return;
    const current=read(world,v,3,storageKey(world,v,3));
    return current?.items.length ? display(current.items) : undefined;
  }
  return {handle,close,hasContents,roof};
}
