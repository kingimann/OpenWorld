// Shared harvesting. Only registered scenery and generated stone can pay out.
// A room owns the damage and regrowth clocks. No saved scenery gets deleted.
import { geology } from "./geology.js";

const grove = [
  [0,-2.4,6.2,17,.92],[2,-5.6,8,53,1.03],[1,-3.8,11.6,152,.93],
  [1,.7,13.8,72,1.07],[3,3.85,5.35,31,1],[32,5.2,7.95,131,1.16],[4,2.2,9.4,75,.78]
];
const treeRadii=[.32,.211,.143,,,,,,,,,,.31,.40,.235,.38,.16,.16,.245,.21,.69,.18,.25,.242];
Object.assign(treeRadii, Object.fromEntries([0.34,0.27,0.22,0.28,0.32,0.23,0.385,0.226,0.29,0.205,0.355,0.245].map((r,i)=>[84+i,r])));
const kind=v=>treeRadii[v] ? "tree" : v>=3&&v<=5||v>=24&&v<=35 ? "rock" : v>=64&&v<=67 ? "log" : "";
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);

export function createHarvest({servers,placed,send,ac,voxel,clock=Date.now}) {
  const sessions=new WeakMap();
  function state(w){
    let s=sessions.get(w);
    if(!s || s.seed!==w.seed){
      const terrain=geology(w.seed);
      const nodes=w.map==="voxel"?grove.map(([variant,x,z,yaw,scale],i)=>({
        id:"grove"+i,variant,x,y:terrain.height(x,z)-.055,z,yaw,scale
      })):[];
      sessions.set(w,s={seed:w.seed,nodes,terrain,active:new Map()});
    }
    return s;
  }
  function target(w,s,id){
    const natural=s.nodes.find(n=>n.id===id);
    if(natural)return natural;
    if(!/^f[0-9a-f]{8}$/.test(id))return;
    const r=placed.get(w,id);
    if(r?.cat!=="fx" || r.kind!=="Nature")return;
    let variant;
    try {variant=JSON.parse(r.data).variant;}catch{return;}
    if(!Number.isInteger(variant)||!kind(variant))return;
    return {id,variant,x:r.x,y:r.y,z:r.z,scale:Math.max(r.sx||1,r.sz||1)};
  }
  const privateView=c=>c.draft || c.draftJoining;
  function publish(w,packet){
    for(const peer of w.players.values())
      if(peer.room===w.id && !privateView(peer) && peer.harvestRoom===w)send(peer.ws,packet);
  }
  function refresh(w,s,now){
    for(const [id,a] of s.active){
      if(now<a.until)continue;
      s.active.delete(id);
      publish(w,{t:"harvest_state",room:w.id,node:{id,damage:0}});
    }
  }
  function tick(){
    for(const w of servers.values()){
      const s=sessions.get(w);
      if(s?.active.size)refresh(w,s,clock());
    }
  }
  function handle(c,m){
    if(m.t!=="harvest_hello" && m.t!=="harvest_hit")return false;
    const w=servers.get(c.room),now=clock();
    if(!w || m.room!==w.id || privateView(c) || (w.studio&&!w.testing))return true;
    const fail=msg=>{send(c.ws,{t:"harvest_refused",room:w.id,msg});return true;};
    if(m.t==="harvest_hello"){
      if(c.harvestRoom===w && now<c.snapshotAt)return true;
      c.snapshotAt=now+500;
      c.harvestRoom=w;
      const s=state(w);
      refresh(w,s,now);
      send(c.ws,{t:"harvest_world",room:w.id,grove:s.nodes,changes:Array.from(s.active.values(),a=>a.node)});
      return true;
    }
    if(!w.placedLoaded || c.harvestRoom!==w || !c.state || c.vehicle || c.hp<=0 ||
       c.blueprintBusy || now<(c.chopAt||0) || !Number.isSafeInteger(m.n) || m.n<1 ||
       m.n<=(c.chopSeq||0))return true;
    c.chopSeq=m.n;
    c.chopAt=now+175;
    const tool=m.tool;
    const drill=tool===707;
    if(drill && (!c.fieldKit || c.restraint || c.state.prop!==707 || !ac.holds(c,707)))return true;
    if(![16,46,47,707].includes(tool) || tool===16 && c.gear?.g===1)return true;
    if(typeof m.id!=="string" || m.id.length>16 || ![m.x,m.y,m.z].every(Number.isFinite))return true;
    const body={...c.state,y:c.state.y+1.19};
    if(distance(body,m)>(tool===16?1.52:2.32))return fail("Move closer to the resource.");
    const s=state(w);
    let reward,amount;
    const note={t:"harvest_state",room:w.id,by:c.id,tool,x:m.x,y:m.y,z:m.z};
    if(m.id==="voxel"){
      if((tool!==47 && !drill) || w.map!=="voxel" || !voxel.mine(w,c,m,s.terrain))return fail("Strike exposed, unmined stone outside protected land.");
      reward=5;amount=1;
    }else{
      const r=target(w,s,m.id);
      if(!r)return fail("This scenery is not a shared resource.");
      const k=kind(r.variant),rock=k==="rock";
      if(rock!==(tool===47 || drill))return fail(rock?"Use a pickaxe.":"Use an axe or hatchet.");
      const radius=(treeRadii[r.variant]||1.45)*Math.min(3,r.scale);
      if(Math.hypot(m.x-r.x,m.z-r.z)>radius+.33 || Math.abs(r.y-m.y)>3.1 ||
          distance(r,body)>radius+3 || !voxel.mayDig(w,c.user,r))return fail("This resource is out of reach or protected.");
      let a=s.active.get(m.id);
      if(a && a.until<=now){s.active.delete(m.id);a=null;}
      if(a?.node.spent)return fail("That resource is already depleted.");
      if(!a && s.active.size>=512)return fail("Wait for resources to regrow.");
      const max=rock?9:k==="tree"?12:6;
      if(!a || a.node.variant!==r.variant || distance(a.origin,r)>.01){
        const angle=Math.atan2(c.state.x-r.x,c.state.z-r.z);
        a={origin:r,node:{id:r.id,variant:r.variant,damage:0,angle,height:Math.min(2.2,Math.max(.45,m.y-r.y)),radius}};
        s.active.set(r.id,a);
      }
      const node=a.node;
      node.damage=Math.min(max,node.damage+(drill?4:tool===16?2:3));
      node.spent=node.damage===max;
      node.fall=Math.atan2(r.x-c.state.x,r.z-c.state.z);
      a.until=now+(node.spent?120000:300000);
      note.node={...node};
      if(node.spent){reward=rock?5:4;amount=rock?3:k==="tree"?4:2;}
    }
    c.chopAt=now+(drill?440:tool===16?700:tool===47?950:825);
    publish(w,note);
    if(reward){
      ac.gained(c,reward,amount);
      send(c.ws,{t:"harvest_reward",room:w.id,id:reward,amount,n:m.n});
    }
    return true;
  }
  return {handle,tick,leave(c){c.harvestRoom=null;c.chopSeq=0;}};
}
