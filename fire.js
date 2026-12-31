// One authoritative simulation per world. No client-supplied victim IDs,
// damage events, or permanent writes to placed objects.
const snapshots = new WeakMap();
const exposure = new WeakMap();
const MAX_PATCHES = 48;
const clamp = (n, min, max, fallback) => Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
const position = p => p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
function dataOf(r) {
  if (typeof r.data !== "string") return null;
  try {
    const d = JSON.parse(r.data);
    return d && typeof d === "object" && !Array.isArray(d) && d.on !== false ? d : null;
  } catch { return null; }
}

// Inverse of a Unity world transform. Euler composition is Z, X, Y.
function localSpace(r) {
  const radians = value => Number.isFinite(value) ? value * Math.PI / 180 : 0;
  const x = radians(r.rx), y = radians(r.ry), z = radians(r.rz);
  const cx = Math.cos(x), sx = Math.sin(x), cy = Math.cos(y), sy = Math.sin(y), cz = Math.cos(z), sz = Math.sin(z);
  const scale = a => a > 0 ? clamp(a, .1, 1000, 1) : 1;
  const w = scale(r.sx), h = scale(r.sy), d = scale(r.sz);
  return p => {
    const dx = p.x - r.x, dy = p.y - r.y, dz = p.z - r.z;
    const ax = cy * dx - sy * dz, az = sy * dx + cy * dz;
    const by = cx * dy + sx * az;
    return { x: (cz * ax + sz * by) / w, y: (cz * by - sz * ax) / h, z: (cx * az - sx * dy) / d };
  };
}

// Authoring units are seconds and metres. The radius here is the fuel's
// catchment, not the radius of its eventual contact-damage cylinder.
const grass = { delay:.8, life:7, width:1.15, height:.85, intensity:.75, radius:.42 };
const bush = { delay:1.6, life:13, width:1.6, height:1.65, intensity:1, radius:.65 };
const tree = { delay:3.2, life:24, width:1.5, height:2.7, intensity:1.15, radius:.48 };
const wood = { delay:3, life:18, width:1.6, height:1.9, intensity:1, radius:.55 };
const structural = { ...wood, radius:1.5 };
const wooden = new Set(["Storage box","Large box","Workbench","Claim post"]);
const decks = new Set(["Floor","Ramp","Stairs","Wide stairs","Grate floor","Hip roof","Skylight roof","Ridge roof","Shed roof","Butterfly roof","Gambrel roof","Barrel roof","Saltbox roof","Triangle floor"]);
const walls = new Map([["Wall",3],["Half wall",1.5],["Low wall",.75],["Window",3],
  ["Wide window",3],["Railing",1.1],["Doorway",3],["Archway",3],["Post and beam",3],
  ["Shopfront",3],["Slit wall",3],["Cross brace",3],["Balustrade",1.1]]);

// Slab intersection in object-local coordinates. Testing the entire line
// prevents narrow, rotated pools and wall panels from being skipped.
function volume(r, halfX, bottom, top, halfZ) {
  const local = localSpace(r);
  const contains = p => {
    const q = local(p);
    return q.y >= bottom && q.y <= top && Math.abs(q.x) <= halfX && Math.abs(q.z) <= halfZ;
  };
  const crosses = (a,b) => {
    const p = local(a), q = local(b);
    let enter = 0, exit = 1;
    function cut(start,end,min,max) {
      const delta = end-start;
      if (Math.abs(delta) < 1e-8) return start >= min && start <= max;
      const t0 = (min-start)/delta, t1 = (max-start)/delta;
      enter = Math.max(enter,Math.min(t0,t1));
      exit = Math.min(exit,Math.max(t0,t1));
      return enter <= exit;
    }
    return cut(p.x,q.x,-halfX,halfX) && cut(p.y,q.y,bottom,top) && cut(p.z,q.z,-halfZ,halfZ);
  };
  return { contains, crosses };
}

function step(world, placed, now, old) {
  const pools = [], fires = [], sources = [], flammable = [], barriers = [];
  const fx = placed.list(world,"fx");
  for (const r of fx) {
    if (!position(r) || r.kind !== "Water") continue;
    const d = dataOf(r);
    if (d) pools.push(volume(r,clamp(d.width,.5,60,4)/2,-clamp(d.depth,.15,10,1),.006,clamp(d.length,.5,60,4)/2));
  }
  const wet = p => pools.some(pool => pool.contains(p));
  const submerged = p => wet(p) || wet({x:p.x, y:p.y+.04, z:p.z});
  function contact(r, width, height, intensity) {
    fires.push({local:localSpace(r), radius:width*.45+.11, height, intensity});
  }
  for (const r of fx) {
    if (!position(r) || r.kind !== "Blaze") continue;
    const d = dataOf(r);
    if (d?.damage !== true || submerged(r)) continue;
    const width = clamp(d.width,.25,8,1), height = clamp(d.height,.2,6,1), intensity = clamp(d.intensity,.2,2,1);
    contact(r,width,height,intensity);
    if (d.spread === true) sources.push({x:r.x,y:r.y,z:r.z, intensity,
      width:Math.min(12,width*Math.max(clamp(r.sx,.1,1000,1),clamp(r.sz,.1,1000,1))),
      height:Math.min(8,height*clamp(r.sy,.1,1000,1)),
      wind:clamp(d.wind,-1,1,0), rate:clamp(d.spreadRate,.25,2,1)});
  }
  const frame = {time:now, fires, pools, patches:[], fuel:new Map()};
  // Legacy and decorative scenes don't scan the building list. Removing or
  // extinguishing all spreading sources also resets this world's spent fuel.
  if (!sources.length) { Object.freeze(frame.patches); return frame; }
  for (const r of fx) {
    if (!position(r) || (r.kind !== "Nature" && r.kind !== "Workshop")) continue;
    const i = dataOf(r)?.variant;
    if (!Number.isInteger(i)) continue;
    const spec = r.kind === "Workshop" ? (i === 8 ? wood : null)
      : (i >= 9 && i <= 11) || (i >= 44 && i <= 63) || i === 68 || i === 69 || i === 71 ? grass
      : (i >= 6 && i <= 8) || (i >= 36 && i <= 43) || i === 76 ? bush
      : i >= 64 && i <= 67 ? wood
      : (i >= 0 && i <= 2) || (i >= 12 && i <= 23) || (i >= 84 && i <= 95) ? tree : null;
    if (spec) flammable.push({r,spec});
  }
  for (const r of placed.list(world,"build")) {
    if (!position(r)) continue;
    const high = walls.get(r.kind);
    if (!high && !wooden.has(r.kind) && !decks.has(r.kind)) continue;
    const d = r.data == null || r.data === "" ? {} : dataOf(r);
    if (!d) continue;
    // Timber (0), cedar siding (4) and board and batten (8) are combustible at any strength.
    if (d.grade != null && d.grade !== 0 && d.grade !== 4 && d.grade !== 8 && ![13,14,17,19].includes(d.grade)) {
      if (high) barriers.push({x:r.x,z:r.z,...volume(r,1.5,-.05,high,.11)});
      continue;
    }
    flammable.push({r,spec:wooden.has(r.kind) ? wood : structural});
  }

  // Resolve active fuel before heating neighbours. Newly lit objects cannot
  // recursively light an entire row during one update.
  const waiting = [];
  function light(f, age) {
    const scale = Math.min(.45+.55*age/1.5, 1, (f.spec.life-age)/(.3*f.spec.life));
    const patch = Object.freeze({id:f.id,x:f.x,y:f.y,z:f.z,width:f.spec.width*scale,
      height:f.spec.height*scale,intensity:f.spec.intensity*scale,wind:f.wind});
    frame.patches.push(patch);
    sources.push({...patch,rate:f.rate});
    contact(patch,patch.width,patch.height,patch.intensity);
  }
  for (const {r,spec} of flammable) {
    if (typeof r.id !== "string" || !r.id || r.id.length > 40 || frame.fuel.has(r.id)) continue;
    const prev = old?.fuel.get(r.id);
    const f = prev && prev.spec === spec && prev.x === r.x && prev.y === r.y && prev.z === r.z
      ? prev : {id:r.id,x:r.x,y:r.y,z:r.z,spec,heat:0};
    frame.fuel.set(f.id,f);
    if (f.spent) continue;
    if (submerged(f)) {
      f.heat=0;
      if (f.lit != null) f.spent=true;
      continue;
    }
    if (f.lit == null) { waiting.push(f); continue; }
    const age = (now-f.lit)/1000;
    if (age >= spec.life) f.spent=true;
    else light(f,age);
  }
  const dt = old?.spreading ? Math.min(1,(now-old.time)/1000) : 0;
  frame.spreading = true;
  const emitting = sources.length;
  for (const f of waiting) {
    if (frame.patches.length >= MAX_PATCHES) break;
    let strongest = 0, source;
    for (let i=0; i<emitting; i++) {
      const fire = sources[i];
      const strength = fire.rate*fire.intensity, dy = f.y-fire.y;
      if (strength <= strongest || dy < -.6 || dy > fire.height+.45) continue;
      const dx = f.x-fire.x, dz = f.z-fire.z, reach=fire.width*.5+f.spec.radius+.75;
      if (Math.abs(dx) >= reach+.6 || Math.abs(dz) >= reach+.6) continue;
      const distance = Math.hypot(dx,dz);
      if (distance >= reach+.6*fire.wind*(distance ? dx/distance : 0)) continue;
      if (pools.some(p => p.crosses(fire,f))) continue;
      if (barriers.some(b => Math.abs(b.x-f.x)<=Math.abs(dx)+1.61 &&
          Math.abs(b.z-f.z)<=Math.abs(dz)+1.61 && b.crosses(fire,f))) continue;
      strongest=strength;
      source=fire;
    }
    f.heat = Math.max(0,f.heat+dt*(strongest || -1));
    if (source && f.heat >= f.spec.delay) {
      f.lit=now; f.wind=source.wind; f.rate=source.rate;
      light(f,0);
    }
  }
  frame.patches.sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  Object.freeze(frame.patches);
  return frame;
}

function simulation(world, placed, now) {
  const prior = snapshots.get(world);
  if (prior && now >= prior.time && now-prior.time < (prior.spreading ? 450 : 50)) return prior;
  const frame = step(world, placed, now, prior && now >= prior.time ? prior : null);
  snapshots.set(world,frame);
  return frame;
}

export function fireSnapshot(world, placed, now=Date.now()) {
  if (!world || world.draft || !placed?.list) return [];
  return simulation(world,placed,now).patches;
}

export function resetFire(client) {
  exposure.delete(client);
}

export function fireDamage(world, client, placed, now=Date.now()) {
  if (!world || world.draft || !placed?.list || !client || client.draft || client.draftJoining ||
      client.vehicle || (client.hp ?? 100) <= 0 || client.shieldUntil > now || !position(client.state)) {
    resetFire(client);
    return 0;
  }
  const frame = simulation(world,placed,now), p=client.state;
  if (frame.pools.some(pool => pool.contains(p) || pool.contains({x:p.x,y:p.y+.9,z:p.z}))) {
    resetFire(client);
    return 0;
  }
  let heat = 0;
  for (const fire of frame.fires) {
    const q = fire.local(p);
    if (q.y < -.64 || q.y > fire.height || q.x*q.x + q.z*q.z >= fire.radius*fire.radius) continue;
    heat = Math.max(heat, fire.intensity);
  }
  let burn=exposure.get(client);
  if (burn && (burn.world !== world || now < burn.last || now-burn.last > 1600)) {
    resetFire(client);
    burn=null;
  }
  if (heat > 0) {
    if (!burn) {
      burn = {world, since:now, until:now, pulses:0};
      exposure.set(client,burn);
    }
    if (burn.since == null) burn.since=now;
    burn.last=now;
    if (now-burn.since >= 1000) { burn.pulses=3; burn.expires=now+3100; }
  } else {
    if (!burn) return 0;
    burn.since=null;
    burn.last=now;
    if (!burn.pulses || now > burn.expires) {
      if (now >= burn.until) resetFire(client);
      return 0;
    }
  }
  // Direct heat and afterburn share the same timer and never add together.
  if (now < burn.until) return 0;
  burn.until=now+950;
  if (heat > 0) return Math.round(12*heat);
  burn.pulses--;
  return 4;
}
