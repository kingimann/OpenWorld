// Keep discrete actions immediate. Distant motion has a single pending
// sample per source/viewer pair and a guaranteed final update.
import {replaceablePose} from "./movement.js";
export function createMotionStream(send,limit){
  const pending=new Map();
  const stats={poses:0,coalesced:0,backlogged:0,bytes:0};
  function deliver(c,text){
    send(c.ws,text);stats.poses++;stats.bytes+=Buffer.byteLength(text);
  }
  function relay(w,c,m,text){
    // A position from before respawn must never land after the new spawn.
    if(m.t==="spawn" || m.t==="despawn"){
      const id=m.entity?.id ?? m.id;
      if(id)pending.get(c)?.delete(id);
      return false;
    }
    if(m.t!=="s")return false;
    const list=pending.get(c);
    if(list?.delete(m.id))stats.coalesced++;
    if(!replaceablePose(m)){
      deliver(c,text);return true;
    }
    const busy=c.ws.bufferedAmount>limit;
    const far=c.state && (m.x-c.state.x)**2+(m.z-c.state.z)**2>80**2;
    if(!busy && !far){deliver(c,text);return true;}
    if(busy)stats.backlogged++;
    if(!list)pending.set(c,new Map());
    pending.get(c).set(m.id,{w,text});
    return true;
  }
  function flush(){
    for(const [c,list] of pending){
      if(c.ws.readyState!==c.ws.OPEN){pending.delete(c);continue;}
      for(const [id,{w,text}] of list){
        if(c.room!==w.id || !w.players.has(id) || w.players.get(c.id)!==c){list.delete(id);continue;}
        if(c.ws.bufferedAmount>limit)break;
        deliver(c,text);list.delete(id);
      }
      if(!list.size)pending.delete(c);
    }
  }
  function leave(c){
    pending.delete(c);
    for(const list of pending.values())list.delete(c.id);
    c.trail=null;
  }
  return {relay,flush,leave,metrics:()=>({...stats,waiting:pending.size})};
}

export function recordPose(c,p,now=Date.now()){
  const trail=c.trail??=[];
  const last=trail.at(-1);
  if(last && (last.room!==c.room || now-last.at>500 || Math.hypot(last.x-p.x,last.z-p.z,last.y-p.y)>6))trail.length=0;
  trail.push({x:p.x,y:p.y,z:p.z,at:now,room:c.room});
  while(trail.length>20 || now-trail[0].at>500)trail.shift();
}
export function rewind(c,at){
  const list=c.trail;
  if(!list?.length || c.vehicle || list[0].room!==c.room || at<list[0].at)return c.state;
  for(let i=1;i<list.length;i++){
    const a=list[i-1],b=list[i];
    if(b.at<=at || b.at===a.at)continue;
    const t=(at-a.at)/(b.at-a.at);
    return {x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,z:a.z+(b.z-a.z)*t};
  }
  return c.state;
}

// Conservative intersections with the interior of unbroken, solid wall
// panels only. Leave doorways and windows to their own geometry.
export function crossesWall(rows,origin,point){
  for(const r of rows){
    if(r.kind!=="Wall")continue;
    const a=(r.ry||0)*Math.PI/180,cos=Math.cos(a),sin=Math.sin(a);
    const localZ=p=>(p.x-r.x)*sin+(p.z-r.z)*cos;
    const start=localZ(origin),end=localZ(point);
    if(start*end>=0)continue;
    const f=start/(start-end);
    const y=origin.y+(point.y-origin.y)*f-r.y;
    if(y<.02 || y>2.78)continue;
    const x=origin.x+(point.x-origin.x)*f-r.x;
    const z=origin.z+(point.z-origin.z)*f-r.z;
    if(Math.abs(x*cos-z*sin)<1.48)return true;
  }
  return false;
}