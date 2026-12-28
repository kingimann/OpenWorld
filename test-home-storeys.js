import assert from "node:assert/strict";
import {designHome} from "./home-designer.js";

// Three wide bays, with a flight running along X and a clear landing.
function plan(width,depth,levels) {
  let key="home2201";
  for(let h=0;h<levels;h++){
    const row=Array(208).fill(0);
    for(let z=0;z<depth;z++) {
      for(let x=0;x<width;x++)row[z*8+x]=1;
      row[136+z*9]=row[136+z*9+width]=1;
    }
    for(let x=0;x<width;x++)row[64+x]=row[64+depth*8+x]=1;
    if(!h) row[64]=4;
    if(h+1<levels)row[1+8*h]=3;
    key+=row.join("");
  }
  return key;
}
const key=plan(5,4,3), home=designHome(key);
assert.equal(home.levels,3);
assert.equal(home.parts.filter(p=>p.kind==="Wide stairs").length,2);
assert.equal(home.parts.filter(p=>p.kind==="Floor").length,38);
assert.equal(home.parts.filter(p=>p.kind==="Balustrade").length,5);
assert.equal(home.parts.filter(p=>p.kind==="Door").length,1);
assert.equal(home.parts.filter(p=>p.kind==="Gable roof").length,20);
assert.equal(home.parts.filter(p=>p.kind==="Foundation").length,20);
assert.equal(home.parts.find(p=>p.kind==="Wide stairs").yaw,90);
assert.equal(home.parts.find(p=>p.kind==="Door").style,2);
assert.equal(home.parts.find(p=>p.kind==="Wall").grade,5);
assert.ok(designHome(plan(8,8,3)).parts.length>300);
assert.ok(designHome(plan(1,1,1)));
const shapes=["Ridge roof","Shed roof","Butterfly roof","Gambrel roof","Barrel roof","Saltbox roof"];
for(const [i,shape] of shapes.entries()){
  const styled="home314"+(i+4)+"116174"+key.slice(8);
  const house=designHome(styled);
  assert.equal(house.key,styled);
  assert.equal(house.parts.filter(p=>p.kind===shape && p.grade===16 && p.yaw===270).length,20);
  assert.equal(house.parts.filter(p=>p.kind==="Wide stairs" && p.grade===17).length,2);
  assert.ok(house.parts.some(p=>p.grade===14));
}
for(const head of ["204116174","144116184","144114174","144116175","140116174","144916174"])
  assert.equal(designHome("home3"+head+key.slice(8)),null);
const change=(index,digit)=>key.slice(0,index)+digit+key.slice(index+1);
for(const bad of [null,{},key+"0",key.slice(1),plan(5,4,4),change(5,9),change(72,1),
    change(9,1),change(9,2),change(8+208+1,3),change(8+208+64,4),change(8+208+136+2,1),
    change(8+416+3,3),change(8+3,0),change(8+64+8+3,2),change(8+64+62,1)])
  assert.equal(designHome(bad),null);
console.log("Home storeys passed");
