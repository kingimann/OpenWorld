// Same 4 x 4 floor plan as StudioHomeLayout. The wire key contains only
// design choices. Dimensions, positions, recipes and permissions stay here.
const finishes = [0,4,5,8,9];
const roofs = ["Gable roof","Hip roof","Floor","Skylight roof","Ridge roof","Shed roof","Butterfly roof","Gambrel roof","Barrel roof","Saltbox roof"];
const walls = [null,"Wall","Window","Wide window","Doorway","Archway"];

export function designHome(key) {
  if(typeof key==="string" && /^home[23]/.test(key))return storeys(key);
  if (typeof key !== "string" || key.length !== 64 ||
      !/^home1[0-4][0-3][0-7][01]{16}[0-5]{40}$/.test(key)) return null;
  const grade=finishes[key[5]], roof=roofs[key[6]], style=1+Number(key[7]);
  const occupied=i=>i>=0 && i<16 && key[8+i]==="1";
  const tiles=[], edges=[], links=Array.from({length:16},()=>[]);
  let left=4, right=-1, front=4, back=-1, start=-1;
  for(let i=0;i<16;i++) if(occupied(i)) {
    const x=i%4, z=i>>2;
    left=Math.min(left,x); front=Math.min(front,z);
    right=Math.max(right,x); back=Math.max(back,z);
    tiles.push({x,z});
  }
  if(!tiles.length) return null;

  for(let e=0;e<40;e++) {
    const horizontal=e<20, n=horizontal?4:5, x=e%20%n, z=Math.floor(e%20/n);
    const a=horizontal ? (z>0 ? 4*z+x-4 : -1) : (x>0 ? 4*z+x-1 : -1);
    const b=x<4 && z<4 ? 4*z+x : -1;
    const lo=occupied(a), hi=occupied(b), type=Number(key[24+e]);
    if(!lo && !hi) { if(type!==0) return null; continue; }
    if(lo && hi) {
      if(type===2 || type===3) return null;
      if(type!==1) { links[a].push(b); links[b].push(a); }
    } else {
      if(type===0 || type===5) return null;
      if(type===4) start=lo?a:b;
    }
    if(type!==0) edges.push({x:horizontal ? x : x-.5, z:horizontal ? z-.5 : z,
      yaw:horizontal ? (lo?0:180) : (lo?90:270),type});
  }
  if(start===-1) return null;
  const seen=new Set([start]);
  for(const i of seen) for(const j of links[i]) seen.add(j);
  if(seen.size!==tiles.length) return null;

  const parts=[];
  function add(kind,p,y,yaw,extras) {
    parts.push({kind,x:(2*p.x-left-right)*1.5,y,z:(2*p.z-front-back)*1.5,yaw,...extras});
  }
  for(const p of tiles) add("Foundation",p,0,0);
  for(const p of edges) add(walls[p.type],p,0,p.yaw,{grade});
  for(const p of edges) if(p.type===4) add("Door",p,0,p.yaw,{style});
  for(const p of tiles) add(roof,p,3,back-front>=right-left && back>front ? 90 : 0);
  if(parts.length>100) return null;
  return {key,width:(right-left+1)*3,depth:(back-front+1)*3,parts};
}

// home2 sends 64 squares (0 empty, 1 solid, 2..5 stair direction) and
// 144 shared edges per floor. Never accept client-authored prices or rows.
function storeys(key) {
  const original=key;
  let grade=finishes[key[5]],covering=0,decking=0,direction=0;
  if(key.startsWith("home3")){
    if(![222,430,638].includes(key.length) || !/^home3[01][0-9][0-9][0-7][01][0-9][01][0-9][0-4][0-5]+$/.test(key))return null;
    grade=+key.slice(5,7); covering=+key.slice(9,11); decking=+key.slice(11,13); direction=+key[13];
    if(![0,10,15,16,4,6,11,13,7,19].includes(covering) || ![0,17,19,4,13,1,7,9,10,2,6].includes(decking) ||
        (key[7]==="0" && covering))return null;
    key="home20"+key.slice(7,9)+key.slice(14);
  }else if(![216,424,632].includes(key.length) || !/^home2[0-4][0-3][0-7][0-5]+$/.test(key))return null;
  const levels=(key.length-8)/208, style=+key[7]+1;
  const cell=(h,i)=>i>=0 && i<64 && h>=0 && h<levels ? +key[8+208*h+i]:0;
  const side=(h,i,s)=>{
    const x=i%8,z=i>>3;
    return +key[72+208*h+[i,73+9*z+x,8+i,72+9*z+x][s]];
  };
  const adjacent=(i,s)=>[i-8,i%8===7?-1:i+1,i+8,i%8===0?-1:i-1][s];
  const solid=(h,i)=>cell(h,i)===1 && cell(h-1,i)<2;
  const links=Array.from({length:64*levels},()=>[]);
  const join=(a,b)=>{links[a].push(b);links[b].push(a);};
  let left=8,right=-1,front=8,back=-1,rooms=0,start=-1;
  for(let h=0;h<levels;h++) {
    let flights=0;
    for(let i=0;i<64;i++) {
      const c=cell(h,i), below=cell(h-1,i);
      if(h && c && !below || below>1 && c!==1) return null;
      if(c){
        left=Math.min(left,i%8); right=Math.max(right,i%8);
        front=Math.min(front,i>>3); back=Math.max(back,i>>3);
      }
      if(solid(h,i))rooms++;
      if(c>1) {
        const up=c-2,rear=(up+2)%4,a=adjacent(i,rear),b=adjacent(i,up);
        if(cell(h+1,i)!==1 || !solid(h,a) || !solid(h+1,b) || side(h,i,rear) || side(h+1,i,up))return null;
        join(h*64+a,(h+1)*64+b);
        flights++;
      }
      for(let s=0;s<4;s++) {
        const j=adjacent(i,s), other=cell(h,j), type=side(h,i,s);
        if(!c){if(!other && type)return null;continue;}
        if(c>1 && other>1 || (c>1 || below>1) && type>=4)return null;
        if(!other) {
          if(type===0 || type===5 || h && type===4)return null;
          if(type===4)start=i;
        } else {
          if(type===2 || type===3)return null;
          if(i<j && type!==1 && solid(h,i) && solid(h,j))join(h*64+i,h*64+j);
        }
      }
    }
    if(h+1<levels && !flights)return null;
  }
  if(start<0)return null;
  const seen=new Set([start]);
  for(const i of seen)for(const j of links[i])seen.add(j);
  if(seen.size!==rooms)return null;

  const parts=[];
  for(let h=0;h<levels;h++)for(let pass=0;pass<5;pass++)for(let i=0;i<64;i++) {
    const c=cell(h,i);
    if(!c)continue;
    const hole=cell(h-1,i)-2,x=(2*(i%8)-left-right)*1.5,z=(2*(i>>3)-front-back)*1.5,y=h*3;
    if(pass===0){if(hole<0)parts.push({kind:h?"Floor":"Foundation",x,y,z,...(decking?{grade:decking}:{}),yaw:0});continue;}
    if(pass===1){if(c>1)parts.push({kind:"Wide stairs",x,y,z,...(decking?{grade:decking}:{}),yaw:(540-90*(c-2))%360});continue;}
    if(pass===4){
      if(!cell(h+1,i))parts.push({kind:roofs[key[6]],x,y:y+3,z,...(covering?{grade:covering}:{}),yaw:direction?(direction-1)*90:back-front>=right-left && back>front?90:0});
      continue;
    }
    for(let s=0;s<4;s++) {
      const j=adjacent(i,s),type=side(h,i,s);
      const rail=hole>=0 && !type && s!==hole;
      if(!rail && (!type || j<i && cell(h,j)) || pass===3 && type!==4)continue;
      const pos={x:x+[0,1.5,0,-1.5][s],y,z:z+[-1.5,0,1.5,0][s],yaw:(540-90*s)%360};
      parts.push(rail?{kind:"Balustrade",...pos}:pass===3?{kind:"Door",...pos,style}:{kind:walls[type],...pos,grade});
    }
  }
  if(parts.length>400)return null;
  return {key:original,levels,width:(right-left+1)*3,depth:(back-front+1)*3,parts};
}
