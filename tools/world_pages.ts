/** GitHub Pages integration for local Studio. Browser input never contains a
 * token, a filesystem path, a Git ref, a shell command or a file to publish. */
import type { WorldScene } from "./world_scene";

export type PublicFiles = Record<"index.html"|"render.js"|"scene.json"|"palette.gz"|"surface.gz",string|Uint8Array>;
const names = ["index.html","render.js","scene.json","palette.gz","surface.gz"] as const;
export type GitHub = (path:string, method?:"GET"|"POST"|"PATCH", body?:object) => Promise<any>;

export const github: GitHub = async (path,method="GET",body) => {
  if (!Bun.which("gh")) throw Error("Instala GitHub CLI (gh) e inicia sesión en este equipo.");
  const child = Bun.spawn(["gh","api","--hostname","github.com","--include","--method",method,
    path,...(body?["--input","-"]:[])],{
    env:{...process.env,GH_PROMPT_DISABLED:"1",GH_PAGER:"cat",GH_DEBUG:undefined},
    stdin:body ? new Blob([JSON.stringify(body)]) : "ignore",stdout:"pipe",stderr:"ignore",
  });
  const timeout = setTimeout(()=>child.kill(),45_000);
  try {
    const [output,code] = await Promise.all([new Response(child.stdout).text(),child.exited]);
    const status = Number(/^HTTP\/\S+ (\d+)/.exec(output)?.[1]);
    if (method==="GET" && status===404) return null;
    if (code!==0 || status<200 || status>=300) {
      if (!status || status===401) throw Error("Comprueba la conexión y la sesión de GitHub CLI con gh auth status.");
      if (status===403) throw Error("GitHub denegó el acceso. Revisa tus permisos y el límite de la API.");
      if (status===409 || status===422) throw Error("El destino cambió o no está disponible. Vuelve a comprobarlo.");
      throw Error("GitHub no completó la operación ("+status+").");
    }
    return JSON.parse(output.split(/\r?\n\r?\n/).slice(1).join("\n\n")||"{}");
  } finally { clearTimeout(timeout); }
};

function hash(value:unknown):string {
  if (typeof value!=="string" || !/^[a-f0-9]{40}$/.test(value)) throw Error("Respuesta de GitHub no válida.");
  return value;
}

type Target = {repo:string;slug:string;head:string|null;enable:boolean;url:string;replace:boolean};
export async function inspectDestination(repo:string,slug:string,api:GitHub=github):Promise<Target> {
  if (typeof repo!=="string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
      /^\.+$/.test(repo.split("/")[1]) || typeof slug!=="string" || (slug!=="" && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)))
    throw Error("Escribe usuario/repositorio y una carpeta en minúsculas con números o guiones.");
  const base="repos/"+repo;
  const info=await api(base);
  if (!info || info.full_name?.toLowerCase()!==repo.toLowerCase() || info.private!==false ||
      info.archived || !info.permissions?.push || info.default_branch==="gh-pages" || (!info.size && !info.pushed_at))
    throw Error("Elige un repositorio público inicializado, con permiso de escritura y una rama principal distinta de gh-pages.");
  const [pages,ref] = await Promise.all([api(base+"/pages"),api(base+"/git/ref/heads/gh-pages")]);
  if (pages && (pages.source?.branch!=="gh-pages" || pages.source?.path!=="/" || pages.build_type!=="legacy" || !ref))
    throw Error("Este sitio usa otra configuración. Selecciona un repositorio con Pages en gh-pages / o uno nuevo.");
  if (!pages && (info.has_pages || !info.permissions.admin || ref))
    throw Error("Para activar Pages usa un repositorio sin rama gh-pages y con permisos de administración.");
  const [owner,name] = info.full_name.split("/");
  const url = new URL(pages?.html_url || ("https://"+owner.toLowerCase()+".github.io/"+
    (name.toLowerCase()===owner.toLowerCase()+".github.io" ? "" : name+"/")));
  if (url.protocol!=="https:" || url.username || url.password || url.search || url.hash)
    throw Error("El sitio debe usar HTTPS.");
  const head = ref ? hash(ref.object?.sha) : null;
  const prefix=slug ? slug+"/" : "";
  const existing = head && await api(base+"/contents"+(slug?"/"+slug:"")+"?ref="+head);
  if (!slug && !existing) throw Error("La portada todavía no contiene un visor de LiveCam. Elige una carpeta.");
  if (existing) {
    if (!Array.isArray(existing) || (slug && existing.length!==names.length) ||
      !names.every(name=>existing.some(item=>item.name===name && item.type==="file")))
      throw Error("El destino no es una escena de LiveCam. Elige una carpeta nueva.");
    const index=await api(base+"/contents/"+prefix+"index.html?ref="+head);
    if (!index || index.encoding!=="base64" || !Buffer.from(index.content,"base64").toString().includes("<title>LiveCam 3D</title>"))
      throw Error("Este destino contiene otro sitio. Elige una carpeta nueva.");
  }
  return {repo,slug,head,enable:!pages,url:url.href.replace(/\/?$/,"/")+prefix,replace:!!existing};
}

export async function deployFlight(target:Target,files:PublicFiles,api:GitHub=github) {
  const {repo,slug,head}=target;
  // Recheck after the operator has reviewed the proposed destination. A
  // non-forcing ref update also rejects a concurrent edit during upload.
  const current=await inspectDestination(repo,slug,api);
  if (JSON.stringify(current)!==JSON.stringify(target)) throw Error("El destino cambió. Revisa el plan de publicación.");
  const base="repos/"+repo;
  const git=base+"/git/";
  const parent=head ? hash((await api(git+"commits/"+head))?.tree?.sha) : undefined;
  const tree=await Promise.all(names.map(async name=>{
    const data=files[name];
    const blob=await api(git+"blobs","POST",{encoding:"base64",content:Buffer.from(data).toString("base64")});
    return {path:(slug?slug+"/":"")+name,mode:"100644",type:"blob",sha:hash(blob.sha)};
  }));
  const root=await api(git+"trees","POST",{base_tree:parent,tree:parent ? tree :
    [...tree,{path:".nojekyll",type:"blob",mode:"100644",content:""}]});
  const treeHash=hash(root.sha);
  if (treeHash===parent) return {url:target.url,commit:head,unchanged:true};
  const commit=await api(git+"commits","POST",{message:"Publish LiveCam flight "+(slug||"on homepage"),tree:treeHash,parents:head?[head]:[]});
  const sha=hash(commit.sha);
  if (head) await api(git+"refs/heads/gh-pages","PATCH",{sha,force:false});
  else await api(git+"refs","POST",{ref:"refs/heads/gh-pages",sha});
  if (target.enable) {
    try { await api(base+"/pages","POST",{source:{branch:"gh-pages",path:"/"}}); }
    catch {
      // A push to a new gh-pages branch can enable Pages automatically.
      const pages=await api(base+"/pages");
      if (pages?.source?.branch!=="gh-pages" || pages.source.path!=="/")
        throw Error("Se creó gh-pages. Activa Pages en la raíz de esa rama desde Settings → Pages.");
    }
  }
  return {url:target.url,commit:sha,unchanged:false};
}

type Draft = {token:string;expires:number;target:Target;files:PublicFiles};
export function pagesEndpoint(api:GitHub=github) {
  let pending:Draft|undefined;
  let busy=false;
  return async (request:Request, action:string, resolve:(id:string,credits:unknown)=>{scene:WorldScene;files:PublicFiles}|undefined) => {
    if (request.method!=="POST" || request.headers.get("origin")!==new URL(request.url).origin ||
        request.headers.get("content-type")!=="application/json") return Response.json({error:"Forbidden"},{status:403});
    if (busy) return Response.json({error:"Espera a que termine la operación actual."},{status:409});
    busy=true;
    try {
      const data=await request.json() as {repo:string;slug:string;id:string;token:string;credits?:unknown};
      if (action==="preview") {
        pending=undefined;
        const project=typeof data.id==="string" && resolve(data.id,data.credits);
        if (!project || project.scene.local || !project.scene.path || !project.scene.publisher || !project.scene.contact)
          throw Error("Aplica el recorrido con el responsable y el contacto público en Proyecto.");
        const target=await inspectDestination(data.repo,data.slug,api);
        const {files,scene}=project;
        const bytes=names.reduce((sum,key)=>sum+Buffer.byteLength(files[key]),0);
        const token=crypto.randomUUID();
        pending={token,expires:Date.now()+300000,target,files};
        return Response.json({token,url:target.url,enable:target.enable,replace:target.replace,bytes,
          publisher:scene.publisher,contact:scene.contact,title:scene.title});
      }
      if (action!=="publish" || !pending || pending.expires<Date.now() || pending.token!==data.token)
        throw Error("Vuelve a comprobar el destino antes de publicar.");
      const plan=pending;
      pending=undefined;
      return Response.json(await deployFlight(plan.target,plan.files,api));
    } catch(error) {
      return Response.json({error:(error as Error).message},{status:400});
    } finally { busy=false; }
  };
}
