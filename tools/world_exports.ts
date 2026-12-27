import { join } from "node:path";

/** Restrict the local Studio to one render at a time, two known presets and
 * a server-chosen destination. Requests cannot supply commands, paths or URLs. */
type State = "running" | "cancelled" | "error" | "ready";
type Job = {
  state: State;
  current: number;
  total: number;
  file: string;
  controller: AbortController;
  error?: string;
};
export type Render = (args: string[], signal: AbortSignal, progress:(n:number,total:number)=>void)=>Promise<void>;
const render: Render = async (args,signal,progress)=>{
  const {movieOptions,renderWorldMovie}=await import("./world_movie");
  await renderWorldMovie(movieOptions(args),{signal,progress});
};

export function movieEndpoint(folder: string, run:Render=render) {
  const jobs=new Map<string,Job>();
  let active:string|undefined;
  return async (req: Request, headers: Headers, path:string, viewer: URL, duration:(id?:string)=>number|undefined)=>{
    const send=(body:object,status=200)=>Response.json(body,{headers,status});
    const missing=()=>send({error:"No se encontró el recorrido o la exportación."},404);
    const post=req.method==="POST";
    if (post && (req.headers.get("origin")!==viewer.origin || req.headers.get("content-type")?.split(";")[0]!=="application/json"))
      return send({error:"Petición no autorizada."},403);
    if (post && path==="movie") {
      if (active) return send({error:"Ya hay un vídeo en proceso."},409);
      const data=await req.json().catch(()=>null) as {path?:string;spherical?:boolean}|null;
      if (typeof data?.spherical!=="boolean" || (data.path!==undefined &&
          (typeof data.path!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.path))))
        return send({error:"Formato de exportación inválido."},400);
      const length=duration(data.path);
      if (!length) return missing();
      // Validate again after reading the request, before acquiring the render slot.
      if (active) return send({error:"Ya hay un vídeo en proceso."},409);
      if (data.path) viewer.searchParams.set("path",data.path);
      const id=crypto.randomUUID();
      const fps=data.spherical?24:30;
      const file=join(folder,"livecam-"+(data.spherical?"360-":"1080p-")+id+".mp4");
      const job: Job={state:"running",current:0,total:Math.ceil(length*fps-1e-8),file,controller:new AbortController()};
      if (jobs.size>=24) jobs.delete(jobs.keys().next().value!);
      jobs.set(id,job);
      active=id;
      const args=["--url",viewer.href,"--out",file,"--fps",String(fps)];
      if (data.spherical) args.push("--spherical","--width","3840","--height","1920");
      void run(args, job.controller.signal,(n,total)=>{job.current=n;job.total=total;})
        .then(()=>{job.state="ready";job.current=job.total;})
        .catch(error=>{
          if (job.controller.signal.aborted) job.state="cancelled";
          else {
            console.error("MP4 render failed",error);
            job.state="error";
            job.error="No se pudo renderizar el vídeo. Comprueba Chromium y FFmpeg en el equipo de Studio.";
          }
        }).finally(()=>{active=undefined;});
      return send({id},202);
    }
    const [,id,action,...extra]=path.split("/");
    const job=jobs.get(id);
    if (!job || extra.length) return missing();
    if (post && action==="cancel" && job.state==="running") job.controller.abort();
    else if (req.method==="GET" && action==="video.mp4" && job.state==="ready") {
      headers.set("Content-Type","video/mp4");
      headers.set("Content-Disposition",'attachment; filename="livecam-'+id+'.mp4"');
      return new Response(Bun.file(job.file),{headers});
    } else if (req.method!=="GET" || action) return missing();
    const {state,current,total,error}=job;
    return send({state,current,total,error});
  };
}
