/** The wire format contains only timed camera poses, relative to the mesh. */
export interface Pose {
  t: number; x: number; y: number; z: number; yaw: number; pitch: number; fov: number;
}
export interface Atmosphere { start:number; end:number; wind:number }
export interface CameraPath {
  sky?: Atmosphere;
  frames: Pose[];
  smooth: boolean;
}

type Box = {x:number; y:number; z:number; sx:number; sy:number; sz:number};
const degrees = (angle: number) => ((angle % 360) + 540) % 360 - 180;

/** Accept eye positions, never feet. Strip arbitrary editor and save metadata. */
export function relativePath(input: unknown, box: Box): CameraPath {
  const data=input as {frames?: Partial<Pose>[]; smooth?: boolean; sky?: Partial<Atmosphere>} | undefined;
  if (!Array.isArray(data?.frames) || data.frames.length<2 || data.frames.length>18001)
    throw Error("El recorrido necesita entre 2 y 18001 posiciones.");
  const frames: Pose[]=[];
  for (const frame of data.frames) {
    const {t,x,y,z,yaw,pitch,fov=54}=frame ?? {};
    const i=frames.length;
    if (![t,x,y,z,yaw,pitch,fov].every(Number.isFinite) || t===undefined || x===undefined || y===undefined ||
        z===undefined || yaw===undefined || pitch===undefined || pitch < -90 || pitch > 90 || fov<6 || fov>100)
      throw Error("Posición o ángulo inválido en el punto "+(i+1)+".");
    if ((!i && t!==0) || (i && t<=frames[i-1].t) || t>600)
      throw Error("El recorrido debe empezar en 0, avanzar y durar como máximo 600 segundos.");
    if (x<box.x || x>=box.x+box.sx || y<box.y || y>=box.y+box.sy || z<box.z || z>=box.z+box.sz)
      throw Error("El punto "+(i+1)+" está fuera de la escena. Amplía la región o ajusta la toma.");
    const last=i ? frames[i-1].yaw : 0;
    frames.push({t,x:x-box.x,y:y-box.y,z:z-box.z,yaw:last+degrees(degrees(yaw)-last),pitch,fov});
  }
  const result:CameraPath={frames,smooth:data.smooth===true};
  if(data.sky!==undefined) {
    const {start,end,wind}=data.sky ?? {};
    if(typeof start!=="number" || typeof end!=="number" || typeof wind!=="number" ||
       ![start,end,wind].every(Number.isFinite) || start<0 || start>1 || end<0 || end>1 || wind<0 || wind>4)
      throw Error("Los valores de iluminación están fuera del rango admitido.");
    result.sky={start,end,wind};
  }
  return result;
}

/** Monotone Hermite slopes avoid camera overshoot at corners and held poses. */
function slope(left: number, right: number) {
  return left*right<=0 ? 0 : 2*left*right/(left+right);
}

export function samplePath(path: CameraPath, seconds: number): Pose {
  const frames=path.frames;
  let low=0, high=frames.length-1;
  if (seconds<=0) return {...frames[0]};
  if (seconds>=frames[high].t) return {...frames[high]};
  while (high-low>1) {
    const m=(high+low)>>1;
    if (frames[m].t>seconds) high=m;
    else low=m;
  }
  const a=frames[low], b=frames[high], prev=frames[low-1], next=frames[high+1];
  const dt=b.t-a.t, u=(seconds-a.t)/dt;
  const field=(k:keyof Pose)=>{
    const delta=b[k]-a[k];
    if (!path.smooth) return a[k]+u*delta;
    const m0=prev ? slope((a[k]-prev[k])/(a.t-prev.t),delta/dt) : 0;
    const m1=next ? slope(delta/dt,(next[k]-b[k])/(next.t-b.t)) : 0;
    return a[k]+delta*u*u*(3-2*u)+dt*u*(1-u)*((1-u)*m0-u*m1);
  };
  return {t:seconds,x:field("x"),y:field("y"),z:field("z"),yaw:field("yaw"),pitch:field("pitch"),fov:field("fov")};
}
