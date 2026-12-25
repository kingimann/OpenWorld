// Shared harvesting. Same seed, gradients and column boundaries as VoxelGen.cs.
// Only mine solid stone at a lattice point. Existing shovel ops cannot remove it.
function gradients(seed) {
  const p=Array.from({length:256},(_,i)=>i);
  let s=(Math.imul(seed,2654435761)+12345)>>>0;
  for(let i=255;i>0;i--){
    s^=s<<13;s^=s>>>17;s^=s<<5;
    const j=(s>>>0)%(i+1);
    [p[i],p[j]]=[p[j],p[i]];
  }
  const gx=[1,-1,1,-1,.7071,-.7071,.7071,-.7071,1,-1,0,0];
  const gy=[0,0,1,-1,.7071,.7071,-.7071,-.7071,1,1,1,-1];
  const fade=t=>t*t*t*(t*(t*6-15)+10);
  const mix=(a,b,t)=>a+(b-a)*t;
  function noise(x,y){
    const i=Math.floor(x),j=Math.floor(y),u=x-i,v=y-j;
    const dot=(a,b)=>{
      const k=p[(p[(i+a)&255]+j+b)&255]%12;
      return gx[k]*(u-a)+gy[k]*(v-b);
    };
    return 1.4*mix(mix(dot(0,0),dot(1,0),fade(u)),mix(dot(0,1),dot(1,1),fade(u)),fade(v));
  }
  return (x,z,count,ridge=false)=>{
    let sum=0,norm=0,amp=1,weight=1;
    for(let i=0;i<count;i++){
      let n=noise(x,z);
      if(ridge){n=1-Math.abs(n);n*=n*weight;weight=Math.min(1,n*1.6);}
      norm+=amp;sum+=amp*n;amp*=.5;
      x=ridge?x*2.1+5.3:x*2.03+17.1;
      z=ridge?z*2.1+11.9:z*2.03-9.7;
    }
    return sum/norm;
  };
}
export function geology(worldSeed) {
  const seed=worldSeed===1931 || !worldSeed ? 5150 : worldSeed;
  const n=gradients(seed),d=gradients(seed+77);
  const smooth=(a,b,v)=>{const t=Math.max(0,Math.min(1,(v-a)/(b-a)));return t*t*(3-2*t);};
  function height(x,z){
    const mount=smooth(.05,.45,n(x*.0011+40,z*.0011-13,2));
    const lumps=d(x*.16,z*.16,2)*.12;
    const h=5+n(x*.0035,z*.0035,4)*16+n(x*.0024,z*.0024,4,true)*38*mount+n(x*.028,z*.028,3)*1.4+lumps;
    const meadow=4.5+n(x*.05,z*.05,2)*.5+lumps;
    return meadow+(h-meadow)*smooth(14,60,Math.hypot(x,z));
  }
  function stone(x,y,z){
    const h=height(x,z),depth=h-y;
    const steep=(height(x+.5,z)-height(x-.5,z))**2+(height(x,z+.5)-height(x,z-.5))**2>1.3;
    const variation=d(x*.07+3,z*.07,2);
    const clay=steep?.35:Math.max(.9+variation*.3,3.2+variation*1.4-Math.max(0,h-20)*.06);
    return depth>.01 && (h<1.4+variation*.6 ? depth>=Math.max(2.2,clay+1) : steep || depth>=clay);
  }
  return {height,stone};
}
