// Vehicle systems share the seat and motion authority in vehicles.js.
// Only the current driver may report a contact. Resolve it against the
// next accepted pose, before releasing the driver or applying any injury.
const clamp = (x,a,b) => Math.max(a,Math.min(b,x));
const round = x => Math.round(x*10000)/10000;
const road = v => v && v.k !== 2 && v.k !== 5 && v.k !== 6;
const truck = k => (k>=7 && k<=10) || (k>=15 && k<=18) || k===21;
const nose = k => k===19 ? 1.225 : k===20 ? 2.21 : truck(k) ? 2.51 : [0,11,12].includes(k) || k>=22 ? 2.1 : [1,4].includes(k) ? 2.4 : 2.5;
const heading = v => Math.atan2(2*(v.qw*v.qy+v.qx*v.qz),1-2*(v.qy**2+v.qx**2));
const axis = v => 1-2*(v.qx**2+v.qz**2);
const speed = v => Math.hypot(v.vx,v.vy,v.vz);
const idle = () => ({dash:8,belt:0,hood:0,glass:0,wheels:0,oil:0,coolant:0,heat:0});
const system = v => v.systems ??= idle();

export function createVehicleSystems({broadcast,damage,placed},exit) {
  function cool(v,now) {
    if (!v.systems || v.e) return;
    v.systems.heat=Math.max(0,v.systems.heat-.045*(now-(v.coolAt??now))/1000);
    v.coolAt=now;
  }
  function info(v) {
    if (!road(v)) return;
    cool(v,Date.now());
    const s=system(v);
    return {...s,oil:round(s.oil),coolant:round(s.coolant),heat:round(s.heat)};
  }
  function emit(w,v,op="sync",extra={}) {
    broadcast(w,{t:"veh_systems",op,id:v.id,sys:info(v),...extra});
    v.syncAt=Date.now();
  }
  function reset(v) {
    if (!road(v)) return;
    const {dash,belt}=system(v);
    v.systems={...idle(),dash,belt,...(v.systems.rims?{rims:v.systems.rims}:{})};
    v.pendingImpact=null;
    v.wear=null;
  }
  function release(v) {
    if (!road(v)) return;
    system(v).belt=0;
    v.coolAt=Date.now();
    v.pendingImpact=null;
    v.motion=null;
  }
  // Work in the car's horizontal frame, including when pointing backwards.
  function action(c,w,v,m) {
    if (!road(v) || v.carrier || c.draft || c.draftJoining || c.replaced || (c.hp??100)<=0) return;
    const now=Date.now(),s=system(v);
    const driving=c.vehicle===v.id && v.seats[0]===c.id && v.holder===c.id;
    if (m.op==="contact") {
      const a=v.motion;
      if (!driving || !a || now-a.at>450 || a.speed<5.5 || v.pendingImpact && now-v.pendingImpact.at<250 ||
          ![m.z,m.impulse,m.loss,m.distance].every(Number.isFinite) || m.impulse<5.5) return;
      v.pendingImpact={...a,at:now,front:Math.abs(nose(v.k)-m.z)<.55,
        impulse:m.impulse,loss:m.loss,wheel:Number.isInteger(m.wheel)?m.wheel:-1,
        distance:clamp(m.distance,0,1),belt:s.belt};
      return;
    }
    if (m.op==="belt") {
      if (!driving || ![0,1].includes(m.on) || s.belt===m.on) return;
      s.belt=m.on;
      emit(w,v,"belt");
      return;
    }
    if (!["hood","oil","coolant"].includes(m.op) || !c.state || v.hp<=0 && m.op!=="hood" ||
        speed(v)>.5 || placed?.lockedFor?.(w,v.id,c) || (v.seats[0] && !driving) || (c.vehicle && !driving)) return;
    const dx=c.state.x-v.x,dz=c.state.z-v.z,y=Math.abs(c.state.y-v.y),angle=heading(v);
    if (!driving && !(Math.hypot(dx,dz)<5 && y<1.6)) return;
    if (m.op==="hood") {
      if (v.k===19) return;
      if (![0,1].includes(m.on) || now-(v.hoodAt||0)<120) return;
      v.hoodAt=now;
      s.hood=m.on;
      emit(w,v,"hood");
      return;
    }
    const gap=dx*Math.sin(angle)+dz*Math.cos(angle)-nose(v.k);
    const side=dx*Math.cos(angle)-dz*Math.sin(angle);
    if (c.vehicle || v.e || (v.k!==19 && !s.hood) || !(Math.abs(side)<1.85 && gap> -1.27 && gap<1.68 && y<1.4)
        || now-(v.fluidAt||0)<240) return;
    cool(v,now);
    if (m.op==="coolant" && s.heat>.28 || s[m.op]<.005) return;
    v.fluidAt=now;
    s[m.op]=Math.max(0,s[m.op]-1);
    emit(w,v,m.op);
  }

  function leaks(v) {
    let motor=0,radiator=0,tank=0;
    const d=v.dents;
    for(let j=0;j<(d?.length||0);j+=4) {
      const depth=clamp((d[j+3]-.22)/.66,0,1)*clamp((1.9-d[j+1])/.6,0,1);
      const front=clamp((d[j+2]/nose(v.k)-.36)/.55,0,1)*depth;
      const rear=clamp((-d[j+2]/nose(v.k)-.36)/.55,0,1)*depth;
      const side=clamp((Math.abs(d[j])-.48)/.41,0,1);
      motor+=front*(.78-.36*side);
      radiator+=front*(1-.47*side);
      tank+=rear*(1-.32*side);
    }
    return {motor:Math.min(1,motor),radiator:Math.min(1,radiator),tank:Math.min(1,tank)};
  }
  const litres=[52,79,15,82,65,0,72,114,96,105,120,72,82,68,91,120,146,156,180,21,85,112,46,64,68,
    42,53,56,72,66,71,54,58,39,51,70,64,69,63,73,67,72,78,86,71];
  function parkedLeaks(world,now) {
    if(!world.players.size || !world.vehicles) return;
    for(const v of world.vehicles.values()) {
      if(!road(v) || v.seats[0] || !v.dents?.length) continue;
      const elapsed=clamp((now-(v.leakAt??v.at??now))/1000,0,1.5);
      v.leakAt=now;
      if(!elapsed) continue;
      const s=system(v),{motor,radiator,tank}=leaks(v);
      const capacity=truck(v.k)?8:([0,11,12,20].includes(v.k) || v.k>=22)?4:5;
      const before=s.oil+s.coolant,fu=v.fu;
      s.oil=Math.min(capacity,s.oil+elapsed*.006*motor);
      s.coolant=Math.min(capacity+3,s.coolant+elapsed*.018*radiator);
      v.fu=round(Math.max(0,fu-tank*.24*elapsed*100/litres[v.k]));
      if(before!==s.oil+s.coolant || fu!==v.fu) emit(world,v,"leak",{fu:v.fu});
    }
  }
  function drive(w,c,v,m,dt,engine) {
    if (!road(v)) return;
    const now=Date.now(),s=system(v),angle=heading(v);
    const dx=Math.sin(angle),dz=Math.cos(angle);
    const a=v.pendingImpact;
    v.pendingImpact=null;
    v.motion={at:now,speed:v.contactSpeed,dx,dz,forward:Math.min(v.contactSpeed,v.vx*dx+v.vz*dz),
      vx:v.vx,vz:v.vz,up:axis(v)};
    let dirty=false;
    if (s.hood && speed(v)>1.25) {s.hood=0;dirty=true;}
    if (Number.isInteger(m.dash) && m.dash>=0 && m.dash<2048 && ((m.dash>>2)&7)<=4 && m.dash!==s.dash) {
      s.dash=m.dash;
      dirty=true;
    }
    if (engine && v.hp>0) {
      const capacity=truck(v.k)?8:([0,11,12,20].includes(v.k) || v.k>=22)?4:5;
      const {motor,radiator}=leaks(v);
      s.oil=Math.min(capacity,s.oil+dt*(.00032+.036*Math.min(1,motor)));
      s.coolant=Math.min(capacity+3,s.coolant+dt*(.00016+.095*Math.min(1,radiator)));
      const loss=clamp(Math.max(radiator,(s.coolant/(capacity+3)-.28)/.62),0,1);
      s.heat=clamp(s.heat+dt*(loss*(.022+.068*(Number.isFinite(m.g)?Math.min(1,Math.abs(m.g)):0))-(1-loss)*.016),0,1);
    } else {
      s.heat=Math.max(0,s.heat-.045*dt);
      if(v.dents?.length) {
        const {motor,radiator}=leaks(v);
        const capacity=truck(v.k)?8:([0,11,12,20].includes(v.k) || v.k>=22)?4:5;
        s.oil=Math.min(capacity,s.oil+dt*.006*motor);
        s.coolant=Math.min(capacity+3,s.coolant+dt*.018*radiator);
      }
    }
    v.coolAt=now;
    for(let i=0;i<4;i++) {
      if (!(s.wheels&(1<<i)) || s.wheels&(256<<i) || !v.wear) continue;
      const rim=s.wheels&(16<<i);
      v.wear[i]+=dt*v.contactSpeed;
      if(v.wear[i]>=(rim?75:45)) {s.wheels|=(rim?256:16)<<i;v.wear[i]=0;dirty=true;}
    }
    if (a && now-a.at<=450) {
      const dv=Math.min(a.impulse,Math.hypot(a.vx-v.vx,a.vz-v.vz),a.speed*1.3);
      const i=a.wheel;
      if (i>=0 && i<4 && a.distance<=.62 && !(s.wheels&(256<<i))) {
        const load=dv*(1-.52*clamp((a.distance-.23)/.39,0,1));
        if (load>=5.5) {
          const threshold=(truck(v.k)?21:17)*(s.wheels&(16<<i) ? .68 : s.wheels&(1<<i) ? .86 : 1);
          s.wheels|=(load>=threshold?273:load>=11?17:1)<<i;
          v.wear??=[0,0,0,0]; v.wear[i]=0;
          dirty=true;
        }
      }
      const loss=Math.min(a.loss,dv,a.forward-v.vx*a.dx-v.vz*a.dz);
      if (!a.belt && a.front && a.up>.63 && a.forward>=16 && loss>=13 && loss>=a.impulse*.72) {
        s.glass|=16;
        const thrust=clamp(.65*a.forward,9,22);
        emit(w,v,"eject",{pid:c.id,vx:round(a.dx*thrust),vy:round(clamp(.23*loss,3.5,6)),vz:round(a.dz*thrust)});
        exit(c,w);
        damage?.(w,c,c,Math.round(clamp((loss-9)*3,12,75)),4);
        return;
      }
    }
    if(dirty || (engine || s.heat>0 || v.dents?.length) && now-(v.syncAt||0)>=1000) emit(w,v);
  }
  function join(v) { cool(v,Date.now()); }
  return {action,drive,info,reset,release,join,parkedLeaks};
}
