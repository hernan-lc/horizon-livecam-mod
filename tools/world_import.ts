import { mkdtemp, open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegionMap, validateRegion } from "./world_region";

const MAX_BYTES = 120_000_000, MAX_REGIONS = 16, IDLE_MS = 30 * 60_000;
type Session = { dir: string; files: Set<string>; last: number; busy: boolean };

class ImportProblem extends Error {
  constructor(readonly status: number, detail: string) { super(detail); }
}
const invalid = () => new ImportProblem(400, "Petición de importación inválida.");
const missing = () => new ImportProblem(404, "La región o la importación ya no está disponible.");
const full = () => new ImportProblem(413, "Se alcanzó el límite de 16 regiones. Cierra la importación y elige una zona más pequeña.");

function regionName(x?: string | null, z?: string | null) {
  for (const part of [x, z]) {
    if (!part || !/^(0|-?[1-9]\d{0,4})$/.test(part)
        || Number(part) < Math.floor(-30_000_000 / 512) || Number(part) > Math.floor(30_000_000 / 512)) throw invalid();
  }
  return "r." + x + "." + z + ".mca";
}

// Count actual bytes even when the client omits Content-Length. Never buffer a whole region.
async function receive(req: Request, max: number, write: (part: Uint8Array) => Promise<void>) {
  const length = req.headers.get("content-length");
  const large = () => new ImportProblem(413, "El archivo supera el tamaño permitido.");
  if (length !== null && !/^\d+$/.test(length)) throw invalid();
  if (Number(length) > max) throw large();
  if (!req.body) throw invalid();
  const reader = req.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw large();
      await write(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  if (!size || (length !== null && Number(length) !== size)) throw invalid();
}

async function upload(req: Request, dir: string, name: string) {
  const temp = join(dir, ".upload");
  try {
    const file = await open(temp, "wx", 0o600);
    try { await receive(req, MAX_BYTES, part => file.writeFile(part)); }
    finally { await file.close(); }
    try { await validateRegion(temp); }
    catch { throw new ImportProblem(422, "El archivo no es una región Anvil válida."); }
    await rename(temp, join(dir, name));
  } finally { await rm(temp, { force: true }); }
}

/** The loopback server checks origin and its private URL prefix before dispatch.
 * Only server-generated session directories and canonical region names reach disk. */
export function worldImport(now: () => number = Date.now) {
  const sessions = new Map<string, Session>();
  const active = new Set<Promise<unknown>>();
  let creating = 0, closed = false;
  function track<T>(task: Promise<T>) {
    active.add(task);
    const done = () => active.delete(task);
    task.then(done, done);
    return task;
  }
  async function discard(id: string, session: Session) {
    sessions.delete(id);
    await rm(session.dir, { recursive: true, force: true });
  }
  function expire() {
    for (const [id, session] of sessions) {
      if (!session.busy && now() - session.last >= IDLE_MS) track(discard(id, session));
    }
  }
  const timer = setInterval(expire, 60_000);
  timer.unref();

  function directory(id: string) {
    if (closed) return;
    expire();
    const session = sessions.get(id);
    if (session) {
      session.last = now();
      return session.dir;
    }
  }

  async function route(req: Request, path: string) {
    if (closed) throw missing();
    expire();
    const mime = req.headers.get("content-type")?.split(";")[0]?.trim();
    if (req.method === "POST" && path === "import") {
      if (mime !== "application/json") throw new ImportProblem(415, "Se esperaba JSON.");
      const parts: Uint8Array[] = [];
      await receive(req, 1024, async part => { parts.push(part); });
      if (!/^\s*\{\s*\}\s*$/.test(Buffer.concat(parts).toString())) throw invalid();
      if (sessions.size + creating >= MAX_REGIONS) throw full();
      creating++;
      try {
        const id = crypto.randomUUID(), dir = await mkdtemp(join(tmpdir(), "livecam-import-"));
        sessions.set(id, { dir, last: now(), files: new Set(), busy: false });
        return Response.json({ id });
      } finally { creating--; }
    }
    const [root, id, action, ...extra] = path.split("/");
    const session = sessions.get(id);
    if (root !== "import" || !session || extra.length) throw missing();
    if (session.busy) throw new ImportProblem(409, "La región se está procesando. Inténtalo de nuevo.");
    if (req.method === "DELETE" && action === undefined) {
      await discard(id, session);
      return Response.json({ ok: true });
    }
    session.busy = true;
    try {
      if (action === "map" && req.method === "GET") {
        const params = new URL(req.url).searchParams;
        const name = regionName(params.get("x"), params.get("z"));
        if (!session.files.has(name)) throw missing();
        try {
          const tile = await readRegionMap(join(session.dir, name), req.signal);
          return new Response(tile, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store" } });
        } catch {
          throw new ImportProblem(422, "No se pudo leer la región. Usa un mundo Java Anvil moderno con compresión compatible.");
        }
      }
      if (action && req.method === "POST") {
        const [, x, z] = action.split(".");
        const name = regionName(x, z);
        if (name !== action) throw invalid();
        if (mime !== "application/octet-stream") throw new ImportProblem(415, "Se esperaba una región binaria.");
        const existing = session.files.has(name);
        let count = 0;
        for (const item of sessions.values()) count += item.files.size;
        if (!existing && count >= MAX_REGIONS) throw full();
        session.files.add(name);
        try { await upload(req, session.dir, name); }
        catch (error) {
          if (!existing) session.files.delete(name);
          throw error;
        }
        return Response.json({ ok: true });
      }
      throw missing();
    } finally {
      session.busy = false;
      session.last = now();
    }
  }

  function handle(req: Request, path: string) {
    return track(route(req, path).catch(error => {
      const problem = error instanceof ImportProblem ? error : new ImportProblem(500, "No se pudo guardar la región en el equipo local.");
      return Response.json({ error: problem.message }, { status: problem.status });
    }));
  }
  async function close() {
    closed = true;
    clearInterval(timer);
    await Promise.allSettled(active);
    await Promise.all(Array.from(sessions, ([id, session]) => discard(id, session)));
  }
  return { handle, close, directory };
}
