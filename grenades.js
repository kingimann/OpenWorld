// One validated release spends a single item. Clients predict visuals only.
// No incoming target, endpoint, fuse or damage is ever used.
import { isGrenade } from "./weapon-table.js";

const FRAG = 48, SMOKE = 49, SNOW = 577, CLOUD_MS = 10000;
const RADIUS = .059, BOUNCE = .38, STEP = .02, DRAG = .12;
const round = x => Math.round(x * 1000) / 1000;

// StudioBase solid panels. Generated scenery and detailed terrain are not
// replicated to Node, so use the thrower's floor and known player-built walls.
function nearbyWalls(world, from) {
  const walls = [];
  for (const b of world.placed?.values() || []) {
    if (b.cat !== "build" || Math.abs(from.x-b.x) > 40 || Math.abs(from.z-b.z) > 40) continue;
    const h = b.kind === "Wall" ? 2.8 : b.kind === "Half wall" ? 1.4 : b.kind === "Low wall" ? .8 : 0;
    if (!h) continue;
    const yaw = (b.ry || 0) * Math.PI / 180;
    walls.push({ x:b.x, y:b.y, z:b.z, h, nx:Math.sin(yaw), nz:Math.cos(yaw) });
  }
  return walls;
}

// A swept center segment against either face. Starting against a panel must
// still let the object bounce away from it on the next step.
function crosses(a, b, wall, radius = 0) {
  const { x, y, z, h, nx, nz } = wall;
  const d = (a.x-x)*nx + (a.z-z)*nz;
  const e = (b.x-x)*nx + (b.z-z)*nz;
  const side = d < 0 ? -1 : 1, offset = .1 + radius;
  if (side*e > offset || side*(e-d) >= 0) return false;
  const t = Math.max(0, (side*offset-d)/(e-d));
  const dy = a.y + t*(b.y-a.y) - y;
  const dx = (a.x + t*(b.x-a.x) - x)*nz - (a.z + t*(b.z-a.z) - z)*nx;
  return dy >= -radius && dy <= h+radius && Math.abs(dx) <= 1.5+radius;
}

function endpoint(m, floor, walls) {
  let { x, y, z, vx, vy, vz } = m;
  for (let i=0; i<Math.round(m.fuse / STEP); i++) {
    const damping = 1 - DRAG*STEP;
    vx *= damping;
    vz *= damping;
    vy = (vy - 9.81*STEP) * damping;
    const p = {x:x+vx*STEP, y:y+vy*STEP, z:z+vz*STEP};
    for (const wall of walls) {
      if (!crosses({x,y,z}, p, wall, RADIUS)) continue;
      const impulse = (1+BOUNCE)*(vx*wall.nx + vz*wall.nz);
      vx -= impulse*wall.nx;
      vz -= impulse*wall.nz;
      p.x = x;
      p.z = z;
      break;
    }
    if (p.y <= floor + RADIUS) {
      p.y = floor + RADIUS;
      const speed = Math.hypot(vx, vz);
      const slide = speed ? Math.max(0, 1 - .66*(1+BOUNCE)*Math.abs(vy)/speed) : 0;
      vx *= slide;
      vz *= slide;
      vy = vy < -.6 ? -vy*BOUNCE : 0;
    }
    ({ x, y, z } = p);
  }
  return { x:round(x), y:round(y), z:round(z) };
}

export function createGrenades({ servers, send, broadcast, ac, here, damage, touch, unshield, npcBlast, vehicleBlast }) {
  let serial = 0;

  // A snowball stops at the first contact. Advance against live players
  // on the server clock, using Unity's undamped fixed-step trajectory.
  function throwSnow(world, owner, ref, spawn, flight, floor, walls) {
    let p = {x:spawn.x,y:spawn.y,z:spawn.z}, vy=spawn.vy, step=0;
    const live=world.grenades;
    function tick(){
      if (servers.get(world.id)!==world || live.get(ref.n)!==flight) return;
      const targetStep=Math.min(250, Math.floor((Date.now()-flight.at)/20));
      while(step<targetStep){
        step++;
        vy-=9.81*STEP;
        const q={x:p.x+spawn.vx*STEP,y:p.y+vy*STEP,z:p.z+spawn.vz*STEP};
        const blocked=walls.some(w=>crosses(p,q,w,.045));
        if(!blocked)p=q;
        let hit;
        if(!blocked && p.y>floor+.045){
          for(const c of world.players.values()){
            if(c===owner || c.user===owner.user || !c.state || c.hp<=0 || c.draft || c.draftJoining || c.vehicle)continue;
            const dy=p.y-c.state.y;
            if(dy<0 || dy>(c.state.low?1.2:1.85))continue;
            if((c.state.x-p.x)**2+(c.state.z-p.z)**2<.38**2){hit=c;break;}
          }
          if(!hit && step<250)continue;
        }
        live.delete(ref.n);
        broadcast(world,{t:"grenade_burst",...ref,...p,age:0});
        if(hit && world.pvp && world.players.get(owner.id)===owner && !owner.draft)
          damage(world,owner,hit,3,13);
        return;
      }
      flight.timer=setTimeout(tick,20);
      flight.timer.unref();
    }
    tick();
  }

  function explode(world, owner, center) {
    const walls = nearbyWalls(world, center);
    function falloff(at, rise) {
      const point = { x:at.x, y:at.y+rise, z:at.z };
      const d = Math.hypot(point.x-center.x, point.y-center.y, point.z-center.z);
      if (!(d < 5.5) || walls.some(w => crosses(center, point, w))) return 0;
      return Math.round(155 * Math.min(1, (5.5-d)/(5.5-.95)));
    }
    for (const c of world.players.values()) {
      if ((!world.pvp && c !== owner) || !c.state || c.hp <= 0 || c.draft || c.vehicle) continue;
      const points = falloff(c.state, .91);
      if (points > 0) damage(world, owner, c, points, 13);
    }
    npcBlast?.(world, owner, falloff);
    vehicleBlast?.(world, owner, falloff);
  }

  function release(client, m, r, id, reply) {
    const [world] = here(client);
    if (!world || world.players.get(client.id) !== client || !client.state || !r || !isGrenade(id))
      return reply(false, "Invalid throwable request");
    if (r <= (client.grenadeSerial || 0)) return reply(false, "Already processed");
    client.grenadeSerial = r;
    if (client.draft || client.draftJoining || client.vehicle || (client.hp ?? 100) <= 0)
      return reply(false, "Throw while on foot in the live world");
    const now = Date.now();
    if (now - (client.thrownAt || 0) < 550 || world.grenades?.size >= 96)
      return reply(false, "Wait a moment before throwing again");
    const { x,y,z,vx,vy,vz } = m;
    const s = client.state;
    if (![x,y,z,vx,vy,vz].every(Number.isFinite) || y < s.y-.1 || y > s.y+2.9 ||
        Math.hypot(x-s.x, z-s.z) > 2.4 || Math.hypot(x-s.x,y-s.y,z-s.z) > 3.2 ||
        Math.hypot(vx,vy,vz) < .5 || Math.hypot(vx,vy,vz) > 17.5)
      return reply(false, "Invalid release position or speed");
    if (ac.supplyCount(client, id) < 1) return reply(false, id===SNOW ? "No snowballs in your online pack" : "No grenade in your online pack");
    const walls = nearbyWalls(world, s);
    if (walls.some(w => crosses({ x:s.x, y:s.y+1.3, z:s.z }, m, w)))
      return reply(false, "Find room in front of you");
    // The server owns the count even for staff and servers with scoring off.
    ac.gained(client, id, -1);
    client.thrownAt = now;
    touch(client);
    const n = serial = serial % 2147483647 + 1;
    const ref = { n, r, id, by:client.id, pid:client.netId };
    const fuse = id === SNOW ? 5 : id === SMOKE ? 1.2 : 1.8;
    const spawn = { t:"grenade_spawn", ...ref, x,y,z,vx,vy,vz, fuse, age:0 };

    const live = world.grenades ||= new Map();
    const flight = { at:now, packet:spawn };
    live.set(n, flight);
    if(id===SNOW){
      reply(true,"");
      broadcast(world,spawn);
      unshield(client,world);
      throwSnow(world,client,ref,spawn,flight,s.y,walls);
      return;
    }
    const center=endpoint(spawn,s.y,walls);
    flight.timer = setTimeout(() => {
      if (servers.get(world.id) !== world || live.get(n) !== flight) return;
      flight.at = Date.now();
      flight.packet = { t:"grenade_burst", ...ref, ...center, age:0 };
      broadcast(world, flight.packet);
      if (id === FRAG) {
        live.delete(n);
        explode(world, client, center);
      } else {
        flight.timer = setTimeout(() => live.delete(n), CLOUD_MS);
        flight.timer.unref();
      }
    }, fuse*1000);
    flight.timer.unref();
    reply(true, "");
    broadcast(world, spawn);
    if (id === FRAG) unshield(client, world);
  }

  function entered(client, world) {
    const now = Date.now();
    for (const f of world.grenades?.values() || []) {
      const age = (now-f.at)/1000;
      if (age < (f.packet.fuse || CLOUD_MS/1000)) send(client.ws, { ...f.packet, age });
    }
  }

  function closed(world) {
    for (const f of world.grenades?.values() || []) clearTimeout(f.timer);
    world.grenades?.clear();
  }

  return { release, entered, closed };
}
