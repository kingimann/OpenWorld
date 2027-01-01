import { IMPACT_TOOLS } from "./weapon-table.js";

// Temporary service state. Never put the lifted pose or a removed service
// wheel into the saved car. A disconnect cancels work still in progress.
export function createGarage({placed,send,broadcast,servers,ac}, {stateOf,mayRide,near,towHeading,level,still,systems}) {
  const LUGS=5;
  const equipped=new WeakMap();
  const heldMessage=(c,tool)=>({t:"veh_garage",op:"held",pid:c.id,netId:c.netId||0,tool});
  function stow(c){
    const old=equipped.get(c);
    if (old && equipped.delete(c)) broadcast(old.world,heldMessage(c,0),c);
  }
  function sync(c,w){
    for(const peer of w.players?.values()||[]){
      const hand=equipped.get(peer);
      if(peer!==c && hand?.world===w && onFoot(peer) && ac.holds(peer,hand.tool))
        send(c.ws,heldMessage(peer,hand.tool));
    }
  }
  function fixture(world,id) {
    if (typeof id!=="string" || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) return null;
    const f=placed?.get(world,id);
    if (f?.cat!=="fx" || f.kind!=="Workshop" || placed.lockedFor?.(world,id,null) ||
        ![f.sx,f.sy,f.sz].every(x=>Math.abs(x-1)<.02) ||
        Math.cos(f.rx*Math.PI/180)*Math.cos(f.rz*Math.PI/180)<.998) return null;
    let variant;
    try { variant=JSON.parse(f.data).variant; } catch { return null; }
    if (!Number.isInteger(variant)) return null;
    return {id,variant,kind:variant-207,x:f.x,y:f.y,z:f.z,ry:f.ry};
  }
  const onFoot=c=>c.state && !c.guest && !c.draft && !c.draftJoining && !c.vehicle && (c.hp??100)>0;
  const available=(w,c,v)=>!v.campLink && !v.carrier && !v.tow && !v.e && !v.seats.some(Boolean) &&
    ![2,5,6].includes(v.k) && still(v) && level(v,.94) && !placed?.lockedFor?.(w,v.id,null) &&
    (!v.holder || v.holder===c.id) && mayRide(c,w,v);
  function align(v,f) {
    if (Math.abs(f.y-v.y)>.95) return null;
    const yaw=towHeading(v), dx=f.x-v.x,dz=f.z-v.z;
    const x=dx*Math.cos(yaw)-dz*Math.sin(yaw), z=dx*Math.sin(yaw)+dz*Math.cos(yaw);
    if (f.kind>=3) {
      if (Math.abs(x)>2.15 || Math.abs(z)<.48 || Math.abs(z)>3.45) return null;
      return z>0 ? 0 : 1;
    }
    return Math.abs(x)<.43 && Math.abs(z)<.9 && Math.abs(Math.cos(yaw-f.ry*Math.PI/180))>.96 ? -1 : null;
  }
  const held=(w,c)=>[...stateOf(w).values()].find(v=>v.garage?.user===c && v.garage.parts.some(p=>p.held));
  const part=(g,i)=>g.parts.find(p=>p.socket===i);
  function swap(v,i,b,j) {
    if (v===b && i===j) return;
    function read(car,n) {
      const s=car.systems;
      return {bits:(s.wheels>>n)&273,wear:car.wear?.[n]||0,rim:((s.rims>>(6*n))&63)||car.k+1};
    }
    function mount(car,n,p) {
      const s=car.systems;
      s.wheels=(s.wheels&~(273<<n))|(p.bits<<n);
      s.rims=(s.rims&~(63<<(6*n)))|((p.rim===car.k+1?0:p.rim)<<(6*n));
      car.wear??=[0,0,0,0];
      car.wear[n]=p.wear;
    }
    const a=read(v,i),other=read(b,j);
    mount(v,i,other);mount(b,j,a);
  }
  const message=(v,op,changer="")=>({t:"veh_garage",op,id:v.id,pid:v.garage.user.id,station:v.garage.f.id,
    lugs:[...v.garage.lugs],parts:v.garage.parts.map(p=>({...p})),tool:v.garage.tool||0,air:v.garage.air||"",kind:v.garage.f.kind,axle:v.garage.axle,corner:v.garage.corner,changer});
  function release(w,v) {
    broadcast(w,message(v,"lower"));
    delete v.garage;
  }
  function valid(w,v) {
    const {user:c,f}=v.garage, now=fixture(w,f.id);
    return now && now.kind===f.kind && near(now,f,.04) && now.ry===f.ry && onFoot(c) &&
      servers.get(c.room)===w && near(c.state,f,16) && available(w,c,v);
  }
  function handle(c,m,id) {
    const w=servers.get(c.room);
    const deny=msg=>send(c.ws,{t:"veh_garage",op:"error",msg});
    if (m.op==="pickup") {
      const request=typeof m.request==="string" && /^[a-f0-9]{32}$/.test(m.request)?m.request:"";
      const fail=msg=>send(c.ws,{t:"veh_garage",op:"pickupDenied",request,msg});
      if (!request || !w || m.room!==w.id || !onFoot(c) || c.blueprintBusy || held(w,c))
        return fail("Finish your action and stand beside the tool.");
      const id=m.station;
      const f=typeof id==="string" && /^f[0-9a-f]{8}$/.test(id) && placed?.get(w,id);
      if (f?.cat!=="fx" || f.kind!=="Workshop" || !near(c.state,f,1.95) || placed.lockedFor?.(w,id,null))
        return fail("Move closer to an available impact gun.");
      // A workshop decoration is free to place. Only the host can supply
      // collectible fixtures outside the temporary Creative inventory.
      if (!w.creative && (!w.owner || f.owner!==w.owner))
        return fail("Only host-placed tools can be collected in this room.");
      let variant;
      try { variant=JSON.parse(f.data).variant; } catch { return fail("Invalid workshop tool."); }
      const tool=variant===153?578:variant===216?579:0;
      // No await between consuming the exact fixture and crediting one pack.
      if (!tool || !placed.drop(w,id)) return fail("That impact gun is unavailable.");
      ac.gained(c,tool,1);
      send(c.ws,{t:"veh_garage",op:"picked",room:w.id,station:id,tool,request});
      broadcast(w,{t:"fx_gone",ids:[id]});
      return;
    }
    if (m.op==="equip") {
      if (m.tool===0) {stow(c);return;}
      if (!w || !onFoot(c) || ![0,1].includes(m.slot) || !IMPACT_TOOLS.includes(m.tool) || !ac.holds(c,m.tool) || held(w,c)){
        stow(c);
        return deny("Equip an impact gun from your pack.");
      }
      const changed=equipped.get(c)?.tool!==m.tool;
      equipped.set(c,{world:w,slot:m.slot,tool:m.tool});
      if(changed)broadcast(w,heldMessage(c,m.tool),c);
      if (m.confirm===true) send(c.ws,{t:"veh_garage",op:"equipped",tool:m.tool,slot:m.slot});
      return;
    }
    if (!w || !id || !onFoot(c)) return deny("Use the garage on foot in the live world.");
    const list=stateOf(w), v=list.get(id), f=fixture(w,m.station);
    if (!v || !f || f.kind<0 || f.kind>4) return deny("Drive the car into a live service bay first.");
    if (m.op==="raise") {
      if (v.garage || !available(w,c,v) || !near(c.state,f,f.kind>=3?2.8:4.6))
        return deny("Park an available car with the engine off and all seats empty.");
      if (held(w,c))return deny("Set down the wheel first.");
      let count=0;
      for(const car of list.values()){
        if(car.garage?.f.id===f.id)return deny("Lift already occupied.");
        if(car.garage?.user===c && ++count>=2)return deny("Lower a vehicle before using a third lift.");
      }
      const axle=align(v,f);
      if (axle===null) return deny("Centre the car on the lift or position the jack beside an axle.");
      v.garage={user:c,f,axle,parts:[],lugs:[0,0,0,0],corner:-1,at:Date.now(),readyAt:Date.now()+900};
      v.pusher=null;
    } else {
      const g=v.garage;
      if (!g || g.user!==c || g.f.id!==f.id || !valid(w,v)) return deny("Only the lift operator can do that.");
      const now=Date.now(), i=m.corner;
      if (m.op==="lower" && near(c.state,f,5)) {
        if(g.parts.some(p=>!p.missing))return deny("Refit loose wheels before lowering.");
        return release(w,v);
      }
      if (!Number.isInteger(i) || i<0 || i>3 || (g.axle>=0 && g.axle!==Math.floor(i/2)) ||
          now<(g.busyUntil||0))return deny("Wait for the raised axle.");
      const p=part(g,i);
      if (m.op==="drop" && p?.held) {
        const angle=(Number.isFinite(c.state.h)?c.state.h:0)*Math.PI/180;
        const point={x:c.state.x+Math.sin(angle)*.82,y:c.state.y,z:c.state.z+Math.cos(angle)*.82};
        if(!near(point,g.f,15))return deny("Stay within 15 m of the service bay.");
        Object.assign(p,point,{held:false});
      } else if (m.op==="take" && p && !p.held && !p.missing && !held(w,c) && near(c.state,p,1.9)) {
        p.held=true;stow(c);
      } else if(m.op==="fit" && p?.held) {
        const b=list.get(m.target), h=b?.garage, j=m.dest;
        const other=h && part(h,j);
        if(!other || other.missing || h.user!==c || !valid(w,b) || !near(g.f,h.f,12) || !near(c.state,b,4.8) ||
           now<(h.busyUntil||0) || !systems.info(v) || !systems.info(b))return deny("Move to an empty hub on your lift.");
        if(other!==p){
          swap(v,i,b,j);
          g.parts[g.parts.indexOf(p)]={...other,socket:i};
        }
        h.parts.splice(h.parts.indexOf(other),1);
        h.at=now;
        for(const car of v===b?[v]:[v,b]){
          broadcast(w,{t:"veh_systems",op:"sync",id:car.id,sys:systems.info(car)});
          broadcast(w,message(car,"fit"));
        }
        g.at=now;return;
      } else if(m.op==="wheel" && !p && !held(w,c) && near(c.state,v,4.8) && now>=g.readyAt) {
        const hand=equipped.get(c);
        if (!hand || hand.world!==w || hand.tool!==m.tool || !ac.holds(c,hand.tool))
          return deny("Draw an impact gun in Primary or Secondary.");
        let hose="";
        if (hand.tool===579) {
          const air=fixture(w,m.air);
          if (air?.variant!==5 || !near(c.state,air,7.9)) return deny("Move the air compressor closer.");
          hose=air.id;
        } else {
          const key=c.user || c.id;
          w.batteries??=new Map();
          if ((w.batteries.get(key)??0)>Date.now()) return deny("Battery charging.");

        }
        // The expected ordinal makes a duplicate press harmless even after
        // the impact animation finishes. A missing wheel has no nuts to undo.
        const missing=!!(systems.info(v)?.wheels & (256<<i));
        if (m.lug!==g.lugs[i]) return deny("Check the current lug nut and try again.");
        g.corner=i;
        g.tool=hand.tool;
        g.air=hose;
        if(!missing && ++g.lugs[i]<LUGS){
          g.at=now;
          g.busyUntil=now+280;
          broadcast(w,message(v,"lug"));
          return;
        }
        g.lugs[i]=0;
        if(hand.tool===578)w.batteries.set(c.user||c.id,now+8000);
        g.parts.push({socket:i,held:!missing,missing});
        if(!missing)stow(c);
        g.busyUntil=now+750;
      } else return deny("Wheel unavailable.");
      g.at=Date.now();
    }
    broadcast(w,message(v,m.op));
  }
  // Only called synchronously inside the verified kit transaction.
  function changeTire(c,id,station,corner) {
    const w=servers.get(c.room), v=w?.vehicles?.get(id), g=v?.garage;
    const p=g && part(g,corner);
    if (!p || g.user!==c || !valid(w,v) || (!p.held && !p.missing) || (p.missing && held(w,c)) ||
        Date.now()<(g.busyUntil||0))return false;
    const changer=fixture(w,station);
    if (changer?.kind!==6 || !near(c.state,changer,2.8) || !near(changer,g.f,12) ||
        (w.changers?.get(station)??0)>Date.now()) return false;
    w.changers??=new Map();
    w.changers.set(station,Date.now()+1800);
    const sys=systems.info(v);
    if (!sys) return false;
    v.systems.wheels &= ~(273<<corner);
    if (v.wear) v.wear[corner]=0;
    p.held=true;p.missing=false;g.corner=corner;
    g.at=Date.now();
    broadcast(w,{t:"veh_systems",op:"sync",id:v.id,sys:systems.info(v)});
    broadcast(w,message(v,"refit",station));
    return true;
  }
  function tick(w,now) {
    for(const c of w.players?.values()||[]){
      const hand=equipped.get(c);
      if(hand && (!onFoot(c) || !ac.holds(c,hand.tool)))stow(c);
    }
    for (const [id,end] of w.batteries||[]) if (now>=end) w.batteries.delete(id);
    for (const [id,end] of w.changers||[]) if (now>=end) w.changers.delete(id);
    for (const v of w.vehicles?.values()||[]) if (v.garage && (!valid(w,v) || now-v.garage.at>180000)) release(w,v);
  }
  return {handle,stow,sync,changeTire,tick,release,message};
}
