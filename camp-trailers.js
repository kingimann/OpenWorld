// Only the server chooses the parked pose. Never write motion from a trailer
// packet into the placed-object store. Drive updates have already passed move().
const lengths=[2.85,3.68,4.55,5.84,7.54,6.52,10.2,13.4,5.25,7.4,2.56,4.20,6.54,2.14,3.7,4.5,5.99];
const angle=x=>Math.atan2(Math.sin(x),Math.cos(x));
const heading=v=>Math.atan2(2*(v.qw*v.qy+v.qx*v.qz),1-2*(v.qy*v.qy+v.qx*v.qx));
const snapshot=l=>({t:"veh_camp",id:l.id,target:l.target,x:l.x,y:l.y,z:l.z,ry:l.yaw*180/Math.PI});
export function campTrailers({placed,send,broadcast,mayRide,canEdit}) {
  function follow(world,v,force=false){
    const l=v.campLink;
    if(!l)return;
    const h=heading(v);
    const x=v.x-l.rear*Math.sin(h), z=v.z-l.rear*Math.cos(h);
    const desired=Math.atan2(x-l.x,z-l.z);
    l.yaw=h+Math.max(-1.187,Math.min(1.187,angle(desired-h)));
    l.x=x-l.arm*Math.sin(l.yaw);
    l.z=z-l.arm*Math.cos(l.yaw);
    l.y=v.y-l.rise;
    const now=Date.now();
    if(force || now-l.sent>=100){broadcast(world,snapshot(l));l.sent=now;}
  }
  function park(world,v){
    const l=v.campLink;
    if(!l)return;
    const r=placed.get(world,l.target);
    if(r?.kind==="Camp" && r.cat==="fx"){
      const pose={x:l.x,y:l.y,z:l.z,ry:l.yaw*180/Math.PI};
      const saved=placed.put(world,{...r,...pose});
      if(saved)broadcast(world,{t:"fx_put",items:[saved]});
    }
    world.campLinks.delete(l.target);
    delete v.campLink;
    broadcast(world,{...snapshot(l),off:true});
  }
  function handle(world,c,m){
    const fail=msg=>send(c.ws,{t:"veh_camp",msg});
    if(!world || !placed || c.replaced || world.players.get(c.id)!==c || c.vehicle ||
       !c.user || c.guest || c.draft || c.draftJoining || !(c.hp>0) || !c.state ||
       typeof m.target!=="string" || typeof m.id!=="string" || m.target.length>40 || m.id.length>80)
      return fail("Stand by the hitch in the live world.");
    const now=Date.now();
    if(now<(c.nextCamp||0))return;
    c.nextCamp=now+250;
    const v=world.vehicles?.get(m.id), r=placed.get(world,m.target);
    if(!v || [2,5,6,19].includes(v.k) || !mayRide(c,world,v) || v.garage || v.tow || v.carrier ||
       v.seats.some(Boolean) || !(Math.hypot(v.vx,v.vy,v.vz)<.55) || v.hp<=0 ||
       1-2*(v.qx*v.qx+v.qz*v.qz)<.92 || r?.kind!=="Camp" || r.cat!=="fx" ||
       placed.lockedFor?.(world,r.id,c) || placed.lockedFor?.(world,v.id,c))
      return fail("Use a parked, accessible vehicle and a free trailer.");
    const user=c.user;
    const link=v.campLink;
    if(r.owner!==user && world.owner!==user && !canEdit(c,world,{placedBy:r.owner}) && !(m.off && link?.driver===user))
      return fail("Only the owner or a world editor can move this trailer.");
    let d;
    try{d=JSON.parse(r.data);}catch{return fail("Trailer data missing.");}
    const length=lengths[d?.variant];
    if(!Number.isInteger(d?.variant) || (d.variant>=5 && d.variant<=9) || !length || d.parent || [r.sx,r.sy,r.sz].some(s=>s!==1) ||
       Math.abs(angle((r.rx||0)*Math.PI/180))>.02 || Math.abs(angle((r.rz||0)*Math.PI/180))>.02)
      return fail("Choose an unscaled, level, towable trailer.");
    const arm=length*.5+1.24;
    const at=m.off ? link : {...r,yaw:r.ry*Math.PI/180};
    if(!at || (m.off && link.target!==r.id))return fail("That trailer is not connected here.");
    const x=at.x+arm*Math.sin(at.yaw), z=at.z+arm*Math.cos(at.yaw);
    if(!(Math.hypot(c.state.x-x,c.state.y-at.y,c.state.z-z)<2.3))return fail("Move closer to the hitch.");
    if(m.off)return park(world,v);
    if(link || world.campLinks?.has(r.id))return fail("Already connected.");
    // Socket depth depends on the body's rear overhang. Bound it by chassis
    // class, then require the actual tongue to be beside the rear bumper.
    const rear=m.rear, h=heading(v), rise=v.y-r.y;
    const max=v.motorhome ? [0,4.6,5.6,6.5][v.motorhome] : [7,8,9,10,15,16,17,18].includes(v.k)?5.5:3.5;
    if(!Number.isFinite(rear) || rear<1 || rear>max || Math.abs(angle(h-at.yaw))>.73 ||
       Math.abs(rise)>.40 || !(Math.hypot(v.x-rear*Math.sin(h)-x,v.z-rear*Math.cos(h)-z)<1.5))
      return fail("Back up and line up with the hitch.");
    const l={id:v.id,target:r.id,arm,rear,rise,x:r.x,y:r.y,z:r.z,yaw:at.yaw,sent:0,driver:user};
    (world.campLinks??=new Map()).set(r.id,l);
    v.campLink=l;
    follow(world,v,true);
  }
  function sync(world,c){
    for(const l of world.campLinks?.values()||[])send(c.ws,snapshot(l));
  }
  return {handle,park,follow,sync};
}


// Local fixture positions match CampBuilder.Furnish. Keep reach checks focused
// on the usable cabinet or mattress even on the 13.4 m double wide.
const widths=[1.78,2.14,2.29,2.42,2.53,3.16,3.66,6.55,3.8,3.5];
export function campFixture(r,bed){
  let i;
  try{i=JSON.parse(r.data).variant;}catch{return null;}
  if(!Number.isInteger(i) || i<0 || i>16 || bed && i>7)return null;
  const half=lengths[i]/2, w=widths[i]/2, cabin=i>=5 && i<=9;
  const deck=cabin?.48:i===0?.60:.76;
  const x=bed ? (cabin ? -w+1.24 : 0) : i>=10 || i===0 ? 0 : -w+.815;
  const z=bed ? -half+(i===0?1.24:.823) : i>=10 ? -half-.15 :
    i===0 ? -half+1.86 : half-(cabin?1.39:.89);
  const angle=r.ry*Math.PI/180, sn=Math.sin(angle), cs=Math.cos(angle);
  return {...r,x:r.x+cs*x*r.sx+sn*z*r.sz,z:r.z+cs*z*r.sz-sn*x*r.sx,y:r.y+deck*r.sy};
}
