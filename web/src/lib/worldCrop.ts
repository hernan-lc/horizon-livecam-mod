/** Filter the local picker before sending any bytes. A save can include
 * entity/POI stores and several dimensions with the same region names. */
export type Region = {file:File; x:number; z:number};
export const keyOf = (x:number,z:number) => "r."+x+"."+z+".mca";
export const regionAt = (x:number,z:number) => keyOf(Math.floor(x/512),Math.floor(z/512));
export function overworld(files:File[]) {
  const groups = [new Map<string,Region>(),new Map<string,Region>(),new Map<string,Region>()];
  for (const file of files) {
    const match=/^r\.(-?\d+)\.(-?\d+)\.mca$/.exec(file.name);
    if (!match || !file.size) continue;
    const path=file.webkitRelativePath?.split("/").slice(1,-1).join("/") ?? "";
    const priority=path==="dimensions/minecraft/overworld/region" ? 0 : path==="region" ? 1 : !path ? 2 : -1;
    if (priority<0) continue;
    const x=Number(match[1]),z=Number(match[2]);
    if (x< -58594 || x>58593 || z< -58594 || z>58593 || file.name!==keyOf(x,z)) continue;
    groups[priority].set(file.name,{file,x,z});
  }
  return groups.find(m=>m.size) ?? groups[2];
}
export function regionKeys(x:number,z:number,radius:number) {
  const result:string[]=[];
  if (![x,z,radius].every(Number.isSafeInteger) || radius<4 || radius>160) return result;
  for(let rz=Math.floor((z-radius)/512);rz<=Math.floor((z+radius-1)/512);rz++)
    for(let rx=Math.floor((x-radius)/512);rx<=Math.floor((x+radius-1)/512);rx++) result.push(keyOf(rx,rz));
  return result;
}
export function readMap(bytes:ArrayBuffer) {
  if (bytes.byteLength!==512*512*6) throw Error("Invalid map");
  const pixels=new Uint8ClampedArray(bytes,0,512*512*4);
  const data=new DataView(bytes,pixels.byteLength);
  const heights=new Int16Array(512*512);
  let left=512,top=512,right=-1,bottom=-1;
  for (let i=0;i<heights.length;i++) {
    heights[i]=data.getInt16(2*i,true);
    if (heights[i]===-32768) continue;
    const x=i%512,z=i>>9;
    left=Math.min(left,x); right=Math.max(right,x);
    top=Math.min(top,z); bottom=Math.max(bottom,z);
  }
  if (right<0) throw Error("No blocks");
  const cx=(left+right)/2,cz=(top+bottom)/2;
  // Find a real column even for a thin or disconnected set of chunks.
  let closest=Infinity,x=0,z=0;
  for (let i=0;i<heights.length;i++) {
    if (heights[i]===-32768) continue;
    const distance=(i%512-cx)**2+((i>>9)-cz)**2;
    if (distance<closest) { closest=distance; x=i%512; z=i>>9; }
  }
  return {pixels,heights,x,z,extent:Math.max(right-left+1,bottom-top+1)};
}
