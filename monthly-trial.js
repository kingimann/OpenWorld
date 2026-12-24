// Free monthly subscription simulation. No billing API and no paid entitlement.
const titles = ["Trailhead","Courier","Scout","Mechanic","Pathfinder","Builder","Ranger","Pioneer","Vanguard","Worldkeeper"];
const month = time => new Date(time).toISOString().slice(0,7);
export function cleanTrial(value, time) {
  const period = month(time), same = value?.period === period;
  const active = same && value.active === true;
  const milliseconds = same && Number.isSafeInteger(value.ms) ? Math.max(0,Math.min(value.ms,31*86400000)) : 0;
  return {period, active, ms:milliseconds};
}
export function trialPass(c, time) {
  const p=c.prog.p;
  if(p.monthlyTrial?.period!==month(time)) p.monthlyTrial=cleanTrial(p.monthlyTrial,time);
  const {period,active,ms}=p.monthlyTrial;
  const tierSeconds=1800;
  return {trial:true,season:period,owned:active,source:active?"Playtest preview":"",
    seasonSeconds:Math.floor(ms/1000),tierSeconds,titles,tier:Math.min(titles.length,Math.floor(ms/1000/tierSeconds))};
}
// Credit time between adjacent accepted movement samples, never a login or a heartbeat.
export function trialMove(c,next,time) {
  const last=c.trialSample, prev=c.state;
  c.trialSample=null;
  if(!c.authed || c.guest || !c.room || !c.prog?.loaded || (c.hp??100)<=0 || !prev ||
     !(next.mx || next.my || c.vehicle) || Math.hypot(next.x-prev.x,next.z-prev.z)<0.001)return;
  c.trialSample={room:c.room,time};
  if(!last || last.room!==c.room || time<=last.time || time-last.time>1500)return;
  const p=c.prog.p;
  if(!p.monthlyTrial || time>=(c.trialBoundary||0)) {
    trialPass(c,time);
    const d=new Date(time);
    c.trialBoundary=Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1);
    if(last.time<Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1))return;
  }
  p.monthlyTrial.ms+=time-last.time;
  c.prog.dirty=true;
}
