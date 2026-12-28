// Ephemeral house guides stay in a single room. This route never grants
// inventory, creates pieces or overrides claims. build_place owns the commit.
export function workSites({send,error,allowed,canBuild,authorized,dist,resolve}) {
  const rooms = new WeakMap();
  let serial = 0;
  function complete(world,piece) {
    const sites=rooms.get(world);
    if(!sites)return;
    for(const team of sites)for(const i of team.work.keys()){
      if(team.plan.parts[i].kind===piece.kind && dist(team.points[i],piece)<.3)team.work.delete(i);
    }
  }
  function run(c, world, m) {
    const deny = msg => error(c,msg);
    if (!world || world.players.get(c.id)!==c || c.replaced || !allowed(c,"site",4,8)) return;
    let sites = rooms.get(world);
    if(!sites)rooms.set(world,sites=new Set());
    let mine;
    const leave = team => {
      team.members.delete(c);
      if(!team.members.size)sites.delete(team);
    };
    for (const s of sites) {
      for (const p of s.members) if (world.players.get(p.id)!==p || p.replaced) s.members.delete(p);
      if (!s.members.size) sites.delete(s);
      else if(s.members.has(c)) mine=s;
    }
    if (m.op==="leave") {
      if(mine && mine.id===m.id)leave(mine);
      return;
    }
    const valid = p => p && [p.x,p.y,p.z].every(n=>Number.isFinite(n) && Math.abs(n)<=5000);
    if (world.draft || c.draft || c.draftJoining || !world.placedLoaded || !canBuild(c,world) ||
        !valid(c.state) || !(c.hp>0)) return deny("Join a playable room with building permission.");
    const snapshot = s => send(c.ws,{t:"build_site",op:"joined",id:s.id,plan:s.plan.key,flags:s.flags,...s.at,
        ry:s.ry,work:[...s.work.values()]});
    if (m.op==="open") {
      if (!allowed(c,"newSite",.5,2) || !valid(m) || dist(m,c.state)>28 || !Number.isInteger(m.flags) ||
          m.flags<8 || m.flags>15 || !Number.isInteger(m.ry) || m.ry%90 || m.ry<0 || m.ry>=360 ||
          typeof m.plan!=="string" || m.plan.length>638) return deny("Check the house location and try again.");
      const plan=resolve(m.plan);
      if(!plan || !plan.parts.length || plan.parts.length>400)return deny("Choose a residential floor plan.");
      const at={x:m.x,y:m.y,z:m.z}, t=m.ry/90, a=[1,0,-1,0][t], b=[0,1,0,-1][t];
      const points=plan.parts.map(p=>({x:at.x+p.x*a+p.z*b,y:at.y+p.y,z:at.z-p.x*b+p.z*a}));
      if(points.some(p=>!valid(p) || dist(c.state,p)>28 || !authorized(world,p,c.user)))
        return deny("Move closer and check every claim on the site.");
      if(mine)leave(mine);
      const team={id:++serial,at,points,ry:m.ry,flags:m.flags,plan,work:new Map(),members:new Set([c])};
      sites.add(team);
      return snapshot(team);
    }
    if(m.op==="join") {
      let nearest, best=40;
      for (const s of sites) {
        const d=dist(s.at,c.state);
        if(d<best && authorized(world,s.at,c.user)){nearest=s;best=d;}
      }
      if(!nearest)return deny("No shared construction site within 40 m.");
      if(mine && mine!==nearest)leave(mine);
      nearest.members.add(c);
      return snapshot(nearest);
    }
    if(!mine || m.id!==mine.id || !Number.isInteger(m.index) || !mine.points[m.index])
      return deny("Rejoin the construction site.");
    const index=m.index, point=mine.points[index];
    if(dist(c.state,point)>5 || !authorized(world,point,c.user))return deny("Move closer and check plot access.");
    const job=mine.work.get(index) || {index,stage:0,delivered:false};
    const msg={t:"build_site",op:"work",id:mine.id};
    if(m.op==="deliver" && (mine.flags&2) && !job.delivered)job.delivered=true;
    else if(m.op==="advance" && (mine.flags&1) && (!(mine.flags&2)||job.delivered) && m.stage===job.stage &&
        job.stage<(["Wall","Window","Wide window","Archway","Doorway"].includes(mine.plan.parts[index].kind)?3:1))job.stage++;
    else return send(c.ws,{...msg,...job});
    mine.work.set(index,job);
    for(const p of mine.members)send(p.ws,{...msg,...job});
  }
  return {run,complete};
}
