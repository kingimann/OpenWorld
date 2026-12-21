// A plate reads server player positions, never client trigger messages. Multiple
// plates feed a single door. Only the final boolean is replicated and persisted.
import { allows } from "./perms.js";

export const HOLD = "Hold door open";
const ENTER = "Player enters";
const claimRadius = Number(process.env.CLAIM_RADIUS) || 25;
const maxSources = 64;
const field = (part,key) => part.v[part.k.indexOf(key)];
const isLink = e => e.on && e.t === "Connection" && field(e,"event") === ENTER && field(e,"action") === HOLD;
const fixed = set => !set?.c?.some(e => e.on && (e.t === "Mover" || e.t === "Spin" || e.t === "Rigidbody"));
const box = set => set?.c?.find(e => e.on && e.t === "BoxCollider" && field(e,"trigger") === "true");

function plainDoor(target) {
  if (target?.cat !== "script" || target.kind !== "Door") return false;
  if (!target.data) return true;
  try {
    const nodes = JSON.parse(target.data)?.nodes;
    return Array.isArray(nodes) && nodes.every(n => ["OnInteract","Door","Sound"].includes(n.type));
  } catch { return false; }
}

// A stationary trigger box in local space. Invert Unity's Z-X-Y rotation and
// scale exactly once per edit. A player's foot point (world movement root) must
// be inside the box. No broad sphere or invisible vertical / floor extension.
function volume(rec, sensor) {
  const center = field(sensor,"center").split(",").map(Number);
  const half = field(sensor,"size").split(",").map(n => Number(n)/2);
  const scale = [rec.sx || 1,rec.sy || 1,rec.sz || 1];
  if (center.length !== 3 || half.length !== 3 || !half.every((h,i) =>
      h > 0 && h * scale[i] <= 10 && Math.abs(center[i] * scale[i]) <= 10 && scale[i] > 0)) return null;
  const [x,y,z] = [rec.rx,rec.ry,rec.rz].map(a => (a || 0)*Math.PI/180);
  const cx = Math.cos(x), cy = Math.cos(y), cz = Math.cos(z);
  const sx = Math.sin(x), sy = Math.sin(y), sz = Math.sin(z);
  return p => {
    const a = p.x-rec.x, b = p.y-rec.y, c = p.z-rec.z;
    const u = cy*a-sy*c, v = sy*a+cy*c;
    const w = cx*b+sx*v;
    return Math.abs((cz*u+sz*w)/scale[0] - center[0]) <= half[0] &&
           Math.abs((cz*w-sz*u)/scale[1] - center[1]) <= half[1] &&
           Math.abs((cx*v-sx*b)/scale[2] - center[2]) <= half[2];
  };
}

export function createDoorSensors({ placed, broadcast, rank, setOf }) {
  const rooms = new WeakMap();
  // A short room-local lease only excludes the sender from this one position
  // test. A failed client, missed Stop or room switch cannot leave it latched.
  const tests = new WeakMap();
  function preview(c, world, active) {
    if (!active || !world || world.draft || !world.players || world.players.get(c.id)!==c ||
        c.guest || !c.user || (rank(c)<1 && !allows(world,c,"build",placed))) {
      tests.delete(c);
      return;
    }
    tests.set(c, { world, until:Date.now()+15000 });
  }
  function room(world) {
    if (!rooms.has(world)) rooms.set(world, { records:[], doors:new Map(), scan:0 });
    return rooms.get(world);
  }

  function validate(c,world,source,set) {
    const links = set?.c?.filter(isLink);
    if (!links?.length) return "";
    if (c.guest || !c.user || (rank(c)<1 && (!allows(world,c,"build",placed) || !allows(world,c,"scripts",placed) ||
        (world.official && (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase() !== "all"))))
      return "You need build and script permissions to connect a door sensor.";
    const sensor = box(set);
    if (!fixed(set) || !sensor) return "Use a stationary object with an enabled Box Collider trigger.";
    if (!volume(source,sensor)) return "Sensor boxes can be up to 20 m across with a center offset up to 10 m.";
    const exempt = rank(c)>=1 || allows(world,c,"edit",placed);
    const claims = exempt ? [] : placed.list(world,"build").filter(r => r.kind === "Claim post" && r.owner !== c.user);
    const claimed = r => claims.some(post => {
      if (Math.hypot(post.x-r.x,post.z-r.z)>claimRadius) return false;
      try { const auth = JSON.parse(post.data)?.auth; return !Array.isArray(auth) || !auth.includes(c.user); }
      catch { return true; }
    });
    for (const link of links) {
      const door = placed.get(world,field(link,"target"));
      if (!plainDoor(door) || !fixed(setOf(world,door.id))) return "Choose a stationary plain Door without a custom script.";
      if (placed.lockedFor?.(world,door.id,c)) return "The door is being edited.";
      if (claimed(source) || claimed(door)) return "A claim protects that object.";
    }
    let count = 0;
    for (const r of placed.list(world,"comp"))
      if (r.id !== "c:"+source.id && r.data?.includes(HOLD) && setOf(world,r.id.slice(2))?.c?.some(isLink)) count++;
    return count >= maxSources ? "This room already has 64 door sensors." : "";
  }

  function scan(world,state) {
    state.records = [];
    // Loading a world or publishing a draft can replace multiple records without
    // comp_set events. Occasionally re-index that world, without parsing unrelated JSON.
    state.scan = Date.now()+1000;
    for (const r of placed.list(world,"comp")) {
      if (!r.data?.includes(HOLD)) continue;
      const id = r.id.slice(2), set = setOf(world,id);
      const sensor = box(set);
      if (!sensor || !fixed(set)) continue;
      const targets = set.c.filter(isLink).map(e => field(e,"target"));
      if (targets.length) state.records.push({id,sensor,targets,record:r});
      if (state.records.length >= maxSources) break;
    }
  }

  function publish(world,id,open,controlled) {
    const door = placed.get(world,id);
    if (door?.cat === "script" && door.kind === "Door") {
      let saved;
      try { saved = JSON.parse(door.state); } catch {}
      const pose = {x:door.x,y:door.y,z:door.z,rx:door.rx||0,ry:door.ry||0,rz:door.rz||0,
                    sx:door.sx||1,sy:door.sy||1,sz:door.sz||1,open};
      const state = JSON.stringify({...saved,...pose});
      placed.setState(world,id,state.length<=4096 ? state : JSON.stringify(pose));
    }
    broadcast(world,{t:"comp_door",id,open,controlled});
  }

  function tickDoors(world,refresh=false) {
    if (!world || world.draft || !world.placedLoaded) return;
    const state = room(world), now = Date.now();
    if (refresh || now>=state.scan) scan(world,state);
    if (!state.records.length && !state.doors.size) return;
    const next = new Map();
    for (const r of state.records) {
      const source = placed.get(world,r.id);
      if (!source?.owner || source.owner !== r.record.owner || placed.get(world,r.record.id) !== r.record) continue;
      if (r.source !== source) { r.source = source; r.inside = volume(source,r.sensor); }
      if (!r.inside) continue;
      let occupied = false;
      if (!(world.comp?.hp.get(r.id)?.hp<=0 || world.comp?.taken.get(r.id)>now)) {
        for (const p of world.players.values()) {
          if (p.draft || !p.state || p.hp<=0 || p.room !== world.id) continue;
          const test = tests.get(p);
          if (test?.world===world && test.until>now) continue;
          if (test) tests.delete(p);
          if (!r.inside(p.state)) continue;
          occupied = true;
          break;
        }
      }
      for (const id of r.targets) {
        const door = placed.get(world,id), comp = placed.get(world,"c:"+id);
        if (!door || door.owner !== source.owner) continue;
        const prev = state.doors.get(id);
        if ((!prev || prev.door !== door || prev.comp !== comp) && (!plainDoor(door) || !fixed(setOf(world,id)))) continue;
        next.set(id,{door,comp,open:occupied || !!next.get(id)?.open});
      }
    }
    for (const [id,d] of next) {
      const old = state.doors.get(id);
      if (old?.open !== d.open || old.door !== d.door) publish(world,id,d.open,true);
    }
    for (const [id] of state.doors) if (!next.has(id)) publish(world,id,false,false);
    state.doors = next;
  }

  function snapshot(world) {
    tickDoors(world,true);
    const doors = rooms.get(world)?.doors || new Map();
    return { sensors:true, doorIds:[...doors.keys()], doorOpen:[...doors.values()].map(d => d.open) };
  }
  return { validate, snapshot, tickDoors, preview,
    active: world => !!rooms.get(world)?.doors.size,
    hasSource: (world,id) => !!rooms.get(world)?.records.some(r => r.id===id),
    controlsDoor:(world,id) => !!rooms.get(world)?.doors.has(id) };
}
