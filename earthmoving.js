// A machine never sends terrain bytes or an amount to credit to a bucket.
// Rooms order the commands. Clients derive actual soil transfers by replaying
// the same columns, just like shovel cuts. A slot is never shared or recycled.
export const earthRoom = (c,w) => !!w && w.map==="voxel" && c.earthRoom===w &&
  !c.draft && !c.draftJoining && !c.guest;

export function allocateSlot(w,list) {
  let last=w.earthHigh || 0;
  if (!last) {
    const log=w.voxel;
    if (!log) return 0;
    for(let i=0;i<log.count*16;i+=16)
      if((log.buf[i]>=14 && log.buf[i]<=20) || log.buf[i]===26 || log.buf[i]===27) last=Math.max(last,log.buf.readUInt16LE(i+2));
  }
  for(const v of list.values()) last=Math.max(last,v.slot||0);
  if(last>=65535) return 0;
  return w.earthHigh=last+1;
}
function permit(c,key,hz,burst) {
  const now=Date.now(), limit=c[key]??={tokens:burst,at:now};
  limit.tokens=Math.min(burst,limit.tokens+(now-limit.at)*hz/1000);
  limit.at=now;
  if(limit.tokens<1) return false;
  limit.tokens--;
  return true;
}
function near(a,b,r) {return !!a && Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)<=r;}
const valid=(x,lo,hi)=>Number.isFinite(x) && x>=lo && x<=hi;
export function freeHandles(w,v,broadcast) {
  if(!v.cartUser) return;
  v.cartUser=null;
  v.tool={tilt:0};
  broadcast(w,{t:"vox_rig",id:v.id,slot:v.slot,tool:v.tool,x:v.x,y:v.y,z:v.z,yaw:Math.atan2(v.qy,v.qw)*360/Math.PI,pid:""});
}

export function createEarthworks({send,broadcast,mayDig,append,listOf,maximum,canUse}) {
  return function earth(c,w,m) {
    const v=w.vehicles?.get(m.id);
    const n=Number.isSafeInteger(m.n)?m.n:-1;
    const reject=(msg="Equipment unavailable.")=>send(c.ws,{t:"vox_refused",id:m.id,n,msg});
    if(!earthRoom(c,w) || !c.state || !v || v.k!==6 || !v.slot || m.slot!==v.slot ||
        v.hp<=0 || v.carrier || v.garage || c.downed || c.hp===0) return reject();
    const cart=v.machine===3,now=Date.now();
    if(cart && v.cartUser && now-v.cartAt>2400) freeHandles(w,v,broadcast);
    if(m.op==="release" && cart && v.cartUser===c.id) return freeHandles(w,v,broadcast);
    if(m.op==="grab" && cart) {
      if(!permit(c,"cartRate",3,4) || c.vehicle || !near(c.state,v,2.8) || v.cartUser ||
          !canUse(c,w,v) || [...w.vehicles.values()].some(x=>x.cartUser===c.id))
        return reject("Handles unavailable.");
      v.cartUser=c.id; v.cartAt=now;
      return broadcast(w,{t:"vox_grab",id:v.id,slot:v.slot,pid:c.id});
    }
    const driver=cart ? v.cartUser===c.id && !c.vehicle && near(c.state,v,3.8) :
      c.vehicle===v.id && v.seats[0]===c.id && v.holder===c.id;
    if(m.op==="rig") {
      if(!driver) return cart ? reject("The handles are no longer yours.") : undefined;
      if(!permit(c,"rigRate",20,8)) return;
      const t=m.tool;
      if(!t || !valid(t.tilt,-66,50)) return;
      if(cart) {
        const travel=.36+Math.min(.5,(now-v.cartAt)/1000)*3.4;
        if(![m.x,m.y,m.z,m.yaw].every(Number.isFinite) || !near(c.state,m,3.1) ||
           !near(v,m,travel) || !valid(t.tilt,-42,0)) return reject("Move closer to the wheelbarrow.");
        const rotation=m.yaw*Math.PI/360;
        Object.assign(v,{x:m.x,y:m.y,z:m.z,qy:Math.sin(rotation),qw:Math.cos(rotation),qx:0,qz:0,
          cartAt:now,tool:{tilt:t.tilt}});
      } else {
        if(!valid(t.boom,-.2,1.01) || !valid(t.reach,1.11,3.68) || !valid(t.height,-1.39,2.86) ||
           !valid(t.swing,-180,180) || (v.machine===2 && Math.abs(t.swing)>75))return;
        v.tool={rear:t.rear===true && v.machine!==0,boom:t.boom,tilt:t.tilt,swing:t.swing,reach:t.reach,height:t.height};
      }
      if(t.tilt< -8) v.lastTip=now;
      return broadcast(w,{t:"vox_rig",id:v.id,slot:v.slot,tool:v.tool,pid:c.id,
        ...(cart?{x:v.x,y:v.y,z:v.z,yaw:m.yaw}:{})},c);
    }
    if(!permit(c,"earthRate",49,24) || listOf(w).count>=maximum) return reject("Earthmoving limit reached.");
    if(![m.x,m.y,m.z].every(x=>valid(x,-1e4,1e4)))return reject();
    const arm=v.machine===1 || (v.machine===2 && v.tool?.rear);
    const range=cart?2.7:arm?6.8:4.2;
    const stroke=m.op==="stroke";
    if(stroke && (c.pressureRoom!==w || [...w.players.values()].some(p=>p.pressureRoom!==w)))
      return reject("Everyone in the room needs the digging update.");
    if(!near(v,m,range+(m.op==="pour"?3:0)) || !mayDig(w,c.user,m,stroke?2:1.3))return reject("Out of reach or protected ground.");
    let kind,value=m.value;
    if(!Number.isInteger(value)||value<0||value>255)return reject();
    if(m.op==="fill") {
      if(!near(c.state,m,4.6)|| !near(c.state,v,range+1) || v.cartUser || c.vehicle || v.seats[0] ||
         !canUse(c,w,v) || !value || value/1024>(c.voxCredit||0)+.0005 || !permit(c,"fillRate",4,3))
        return reject("Bucket unavailable or no soil on the shovel.");
      c.voxCredit=Math.max(0,c.voxCredit-value/1024);
      kind=cart?19:arm?20:17;
    } else {
      if(!driver || (!cart && (!v.fu || !v.e))) return reject();
      if(m.op==="pour") {
        if(value<1 || value>8 || n!==-1-value || !v.lastTip || now-v.lastTip>2250)return reject();
        kind=16;
      } else if(!cart && v.tool && (v.machine!==1||v.tool.rear) && !v.carrier &&
                m.y<v.y+1.3 && m.y>v.y-(arm?3:1.6) && (stroke || m.op==="cut" || (!arm && m.op==="push")))
        kind=stroke?(arm?27:26):arm?15:m.op==="push"?18:14;
      else return reject();
    }
    const b=Buffer.alloc(16);
    b[0]=kind;b[1]=value;b.writeUInt16LE(v.slot,2);
    b.writeFloatLE(m.x,4);b.writeFloatLE(m.y,8);b.writeFloatLE(m.z,12);
    const q=append(w,b);
    broadcast(w,{t:"vox_op",by:c.id,id:v.id,n,q,o:b.toString("base64")});
  };
}
