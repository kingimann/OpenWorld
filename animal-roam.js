// Only live poses travel on this channel. Never edit placements or save a walk.
const farm = [.93,.93,1.38,1.04,.72,1.08,.84,.48,.55];
const wild = [[.55,6,3.6],[.7,5,5],[1.3,10,5],[.9,9,4.5],[1.1,10,5]];
const rad = Math.PI/180;
const sq = x=>x*x;
const round = x=>Math.round(x*1000)/1000;
const distance = (p,q)=>sq(p.x-q.x)+sq(p.z-q.z);
function spawn(r) {
  let d;
  try { d=JSON.parse(r.data); } catch { return null; }
  if (!Number.isInteger(d?.variant)) return null;
  const i=d.variant-108;
  const profile=r.kind==="Wildlife" ? wild[d.variant] :
    farm[i] && [farm[i], i>=7?3.4:i===2?9:6, i>=7?1.65:i===2?3.6:2.5];
  if(!profile) return null;
  const [speed,radius,fear]=profile, scale=Math.max(.16,Math.min(4,Math.abs(r.sy)||1));
  return {home:r,x:r.x,z:r.z,h:(r.ry||0)*rad,walk:speed*scale,range:radius*scale,fear,
    speed:0,panic:0,turn:0,rest:0,walkTime:0,probe:null,
    space:scale*(r.kind==='Wildlife'?[.18,.12,.38,.27,.58][d.variant]:i>=7?.22:i>=4?.48:.73)};
}
// Keep the closest neighbour in view when passing. A turn is preferable
// to a sideways push, which would slide the feet across the ground.
function avoid(a,cells) {
  const x=Math.floor(a.x/6),z=Math.floor(a.z/6);
  let closest=Infinity, angle=null;
  for(let i=x-1;i<=x+1;i++)for(let j=z-1;j<=z+1;j++){
    const group=cells.get(i*4096+j);
    if(!group)continue;
    for(const b of group){
      if(b===a || Math.abs(a.home.y-b.home.y)>1.5)continue;
      const d=distance(a,b),gap=a.space+b.space;
      if(d>=closest || d>sq(gap*1.45))continue;
      const bearing=Math.atan2(b.x-a.x,b.z-a.z);
      if(d>.0001 && Math.cos(bearing-a.h)<0)continue;
      closest=d;
      angle=d<.0001 ? (a.home.id<b.home.id?-1:1)*Math.PI/2 : bearing+(Math.sin(bearing-a.h)>0?-1:1)*1.8;
    }
  }
  return angle;
}
function advance(a,player,dt,cells) {
  const {home,walk,range,fear}=a;
  a.turn-=dt; a.panic-=dt; a.rest-=dt; a.walkTime-=dt;
  if(distance(a,home)>range*range)a.returning=true;
  if(distance(a,home)<sq(range*.56))a.returning=false;
  const returning=a.returning;
  const close=player && distance(a,player)<fear*fear;
  if(returning) a.panic=0;
  else if(close && a.turn<=0) {
    a.panic=1.5;
    a.escape=Math.atan2(a.x-player.x,a.z-player.z);
  }
  if(a.walkTime<=0 && a.rest<=0) {
    const angle=Math.random()*2*Math.PI, length=(.4+Math.random()*.45)*range;
    a.goal={x:home.x+Math.sin(angle)*length,z:home.z+Math.cos(angle)*length};
    a.walkTime=4+Math.random()*3;
    a.rest=a.walkTime+1+Math.random()*2;
  }
  if(a.turn<=0){
    const detour=avoid(a,cells);
    if(detour!=null){a.detour=detour;a.turn=.88;}
  }
  const goal=returning ? home : a.goal;
  const alert=a.panic>0;
  const moving=alert||returning||a.turn>0||(a.walkTime>0 && distance(a,goal)>.04);
  let desired=0;
  if(moving) {
    const h=a.turn>0?a.detour:alert?a.escape:Math.atan2(goal.x-a.x,goal.z-a.z);
    const delta=Math.atan2(Math.sin(h-a.h),Math.cos(h-a.h));
    const max=(alert||a.turn>0?205:115)*rad*dt;
    a.h+=Math.max(-max,Math.min(max,delta));
    if(Math.abs(delta)<.85) desired=walk*(alert?2.05:1);
  }
  const inc=walk*(alert?5:3)*dt;
  a.speed+=Math.max(-inc,Math.min(inc,desired-a.speed));
  a.x+=Math.sin(a.h)*dt*a.speed; a.z+=Math.cos(a.h)*dt*a.speed;
  return {id:home.id,x:round(a.x),z:round(a.z),h:round(a.h/rad%360),v:round(a.speed),alert};
}
export function createAnimalRoam({servers,placed,send,backlog=262144}) {
  const rooms=new WeakMap();
  let frame=0;
  const live=(c,w)=>c.room===w.id && c.state && c.fieldGear!==false && !c.draft && !c.draftJoining;
  function tick(){
    frame++;
    for(const w of servers.values()){
      if(w.studio && !w.testing){rooms.delete(w);continue;}
      if(!w.players.size || w.draft) continue;
      const viewers=[];
      for(const c of w.players.values()) if(live(c,w)) viewers.push({c,items:[]});
      if(!viewers.length) continue;
      let actors=rooms.get(w);
      if(!actors)rooms.set(w,actors=new Map());
      // Cache parsed variants, including non-animal workshop furniture.
      for(const [id,slot] of actors) if(placed.get(w,id)!==slot.record) actors.delete(id);
      const cells=new Map(), active=[];
      for(const r of placed.list(w,"fx")){
        if(r.kind!=="Workshop" && r.kind!=="Wildlife")continue;
        let slot=actors.get(r.id);
        if(!slot || slot.data!==r.data || slot.x!==r.x || slot.y!==r.y || slot.z!==r.z || slot.ry!==r.ry || slot.sy!==r.sy){
          slot={record:r,data:r.data,x:r.x,y:r.y,z:r.z,ry:r.ry,sy:r.sy,actor:spawn(r)};
          actors.set(r.id,slot);
        }
        const a=slot.actor;
        if(!a)continue;
        if(!viewers.some(({c})=>distance(c.state,r)<=85*85))continue;
        const key=Math.floor(a.x/6)*4096+Math.floor(a.z/6);
        if(!cells.has(key))cells.set(key,[]);
        cells.get(key).push(a);
        active.push(a);
      }
      for(const a of active){
        const r=a.home;
        let near=null,best=Infinity;
        for(const {c} of viewers){
          const d=distance(c.state,a);
          if(d<best && Math.abs(c.state.y-r.y)<3 && (c.hp??100)>0){near=c;best=d;}
        }
        a.probe=near;
        const pose=advance(a,near?.state,.1,cells);
        for(const {c,items} of viewers){
          const d=distance(c.state,r);
          if(d>85*85 || (d>30*30 && frame%5))continue;
          items.push(c===near ? {...pose,probe:true} : pose);
        }
      }
      for(const {c,items} of viewers){
        if(c.ws.bufferedAmount>backlog)continue;
        for(let i=0;i<items.length;i+=32)send(c.ws,{t:"animal_frame",frame,items:items.slice(i,i+32)});
      }
    }
  }
  // Only the nearest observer can signal a blocked step. No client-supplied
  // position, target, speed or heading is accepted.
  function blocked(c,m){
    const w=servers.get(c.room);
    const a=w && rooms.get(w)?.get(m.id)?.actor;
    if(!a || !live(c,w) || (c.hp??100)<=0 || a.speed<.01 || a.probe!==c || a.turn>0 || !Number.isSafeInteger(m.frame) ||
      m.frame>frame || frame-m.frame>5 || distance(c.state,a)>30*30 || placed.get(w,m.id)!==a.home)return;
    a.turn=1.35; a.speed=0;
    a.detour=a.h+(Math.random()<.5?-1:1)*110*rad;
  }
  return {tick,blocked};
}