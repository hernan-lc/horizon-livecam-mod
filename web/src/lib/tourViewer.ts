// Exported verbatim with Function.toString(). Keep all runtime dependencies,
// including the projection shader, inside this function.
export function mountTour(root: HTMLElement) {
  type Level = { cols: number; rows: number; tileSize: number; pattern: string };
  type Scene = { title: string; preview: string; levels: Level[] };
  type Tour = { version: number; title: string; publisher?: string; contact?: string; scenes: Scene[] };

  const icon = (path: string) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  root.id = "tour";
  root.innerHTML = `
    <style>
      #tour {position:fixed;inset:0;overflow:hidden;background:#13181c;color:white;font:14px/1.35 system-ui,sans-serif;color-scheme:dark;user-select:none}
      #tour canvas {display:block;width:100%;height:100%;touch-action:none;cursor:grab}
      #tour canvas:active {cursor:grabbing}
      #tour :focus-visible {outline:2px solid #a4e5ff;outline-offset:-3px}
      #tour header,#tour footer {box-sizing:border-box;position:absolute;left:0;right:0;pointer-events:none;text-shadow:0 1px 4px #0009}
      #tour header {top:0;padding:clamp(16px,3vw,36px) 5% 60px;background:linear-gradient(#0009,transparent)}
      #tour h1 {margin:4px 0;font-size:clamp(20px,3vw,34px);font-weight:600;line-height:1.15;letter-spacing:-.025em;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
      #tour strong {font-size:12px;letter-spacing:.1em}
      #tour footer {bottom:0;padding:55px 10px max(10px,env(safe-area-inset-bottom));text-align:center;background:linear-gradient(transparent,#000a 70%,#000c)}
      #tour nav {pointer-events:auto;display:inline-flex;align-items:center;gap:2px;max-width:100%;padding:4px;background:#111820e8;border:1px solid #ffffff3d;border-radius:14px;box-shadow:0 2px 12px #0002;box-sizing:border-box}
      #tour button,#tour select {font:inherit;font-weight:500;cursor:pointer;height:44px;border:0;border-radius:10px;color:inherit;background:transparent}
      #tour select {min-width:0;max-width:36vw;text-overflow:ellipsis;padding-left:6px}
      #tour option {background:#171e25}
      #tour button {padding:0;width:clamp(36px,10vw,44px);flex-shrink:0}
      #tour button:hover,#tour button[aria-pressed=true] {background:#ffffff26}
      #tour svg {display:block;width:21px;margin:auto}
      #tour small {display:block;font-size:11px;margin-top:8px;overflow-wrap:anywhere}
      #tour address {font:inherit;font-size:12px;user-select:text;pointer-events:auto;width:fit-content;max-width:100%;margin:2px auto;overflow-wrap:anywhere}
      #tour p {margin:0 0 12px}
      @media(max-height:420px) {#tour footer {padding-top:12px} #tour header {padding:10px 18px 20px} #tour p:not([role=alert]) {display:none}}
    </style>
    <canvas role="application" aria-label="Vista 360°. Arrastra o usa las flechas para girar, más y menos para acercar o alejar, Inicio para centrar." tabindex="0"></canvas>
    <header><strong>360°</strong><h1></h1></header>
    <footer>
      <p role="status">Cargando panorama…</p>
      <nav aria-label="Cámara">
        <select aria-label="Punto de vista" hidden></select>
        <button aria-pressed="false" aria-label="Giro automático" title="Giro automático">${icon("M8 5v14l11-7z")}</button>
        <button aria-label="Alejar" title="Alejar">${icon("M5 12h14")}</button>
        <button aria-label="Acercar" title="Acercar">${icon("M5 12h14M12 5v14")}</button>
        <button aria-label="Centrar vista" title="Centrar vista">${icon("M12 2v4m0 12v4M2 12h4m12 0h4M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M11 12h2")}</button>
        <button aria-label="Pantalla completa" title="Pantalla completa">${icon("M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5")}</button>
      </nav>
      <small>NO ES UN PRODUCTO OFICIAL DE MINECRAFT. NO ESTÁ APROBADO NI ASOCIADO CON MOJANG O MICROSOFT.</small>
      <address></address>
    </footer>`;

  const canvas = root.querySelector("canvas")!;
  const select = root.querySelector("select")!;
  const [spin, minus, plus, center, full] = root.querySelectorAll("button");
  const status = root.querySelector("p")!;
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
  const cpu = gl ? null : canvas.getContext("2d", { alpha: false });
  const pi = Math.PI;
  let yaw = 0, pitch = 0, fov = 78;
  let frame = 0, spinning = false, lastTime = 0;
  let scene: Scene, signal: AbortSignal, controller: AbortController;
  let level: Level, ready = false, pending = 0;
  const loaded = new Set<number>();
  let pixels: Uint32Array;
  let camera: WebGLUniformLocation | null;
  let size = 0;

  function setupGPU(g: WebGL2RenderingContext) {
    const program = g.createProgram()!;
    for (const [type, code] of [
      [g.VERTEX_SHADER, `#version 300 es
        out vec2 screen;
        void main(){
          screen=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
          gl_Position=vec4(screen,0.,1.);
        }`],
      [g.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        in vec2 screen;
        uniform vec4 camera;
        uniform sampler2D viewMap;
        out vec4 color;
        void main(){
          vec3 ray=normalize(vec3(screen*camera.xy,1.));
          float c=cos(camera.w),s=sin(camera.w);
          float a=atan(ray.x,ray.z*c-ray.y*s)+camera.z;
          float b=asin(clamp(ray.y*c+ray.z*s,-1.,1.));
          color=texture(viewMap,vec2(.5+a/6.283185307,.5-b/3.141592654));
        }`],
    ] as const) {
      const shader = g.createShader(type)!;
      g.shaderSource(shader, code);
      g.compileShader(shader);
      g.attachShader(program, shader);
      g.deleteShader(shader);
    }
    g.linkProgram(program);
    if (!g.getProgramParameter(program, g.LINK_STATUS)) throw Error();
    g.useProgram(program);
    camera = g.getUniformLocation(program, "camera");
    g.bindTexture(g.TEXTURE_2D, g.createTexture());
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
  }

  // Keep just one atlas. Start with the stretched preview, then overwrite
  // small regions without ever keeping a second full-resolution scene.
  function paint(image: ImageBitmap, x = 0, y = 0, base = false) {
    const w = base ? size : level.tileSize;
    const h = base ? size / 2 : w;
    if (gl && !base) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, image);
      return;
    }
    const source = document.createElement("canvas");
    source.width = w;
    source.height = h;
    const ctx = source.getContext("2d")!;
    ctx.drawImage(image, 0, 0, w, h);
    if (gl) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    else {
      const data = new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer);
      if (base) pixels = data;
      else for (let i = 0; i < h; i++) pixels.set(data.subarray(w * i, w * (i + 1)), (y + i) * size + x);
    }
    source.width = 0;
  }

  // One ray formula for the visible tile set and the software renderer.
  function sample(x: number, y: number, c: number, s: number) {
    const forward = c - y * s;
    const u = .5 + (Math.atan2(x, forward) + yaw) / (2 * pi);
    const v = .5 - Math.atan2(s + y * c, Math.sqrt(x*x + forward*forward)) / pi;
    return Math.min(size / 2 - 1, Math.floor(v * size / 2)) * size + Math.floor((u - Math.floor(u)) * size);
  }

  function schedule() {
    if (!frame && ready) frame = requestAnimationFrame(draw);
  }
  function draw(time: number) {
    frame = 0;
    if (!ready) return;
    if (spinning) {
      if (lastTime) yaw += Math.min(time - lastTime, 60) * .00018;
      lastTime = time;
      schedule();
    }
    const { width, height } = canvas;
    const scale = Math.tan(fov * pi / 360) / Math.max(width, height);
    const c = Math.cos(pitch), s = Math.sin(pitch);
    if (gl) {
      gl.viewport(0, 0, width, height);
      gl.uniform4f(camera, width * scale, height * scale, yaw, pitch);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else if (cpu) {
      const img = cpu.createImageData(width, height);
      const out = new Uint32Array(img.data.buffer);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        out[y*width+x] = pixels[sample((2*x+1-width)*scale, (height-2*y-1)*scale, c, s)];
      }
      cpu.putImageData(img, 0, 0);
    }
    // A coarse frustum grid also works at the seam and near the poles.
    // Re-evaluate after each load, rather than queueing invisible tiles.
    for (let j = 0; j <= 32 && pending < 3; j++) for (let i = 0; i <= 32 && pending < 3; i++) {
      const p = sample((i/16-1)*width*scale, (j/16-1)*height*scale, c, s);
      const x = Math.floor((p % size) / level.tileSize);
      const y = Math.floor(p / size / level.tileSize);
      const id = y * level.cols + x;
      if (!loaded.has(id)) {
        loaded.add(id);
        pending++;
        const path = level.pattern.replace("{x}", String(x)).replace("{y}", String(y));
        void tile(path, x, y, signal);
      }
    }
  }

  async function read(path: string, signal?: AbortSignal) {
    const response = await fetch(path, { signal, mode: "same-origin", redirect: "error", credentials: "omit" });
    if (!response.ok) throw Error();
    return response;
  }
  async function tile(path: string, x: number, y: number, token: AbortSignal) {
    let image: ImageBitmap | undefined;
    try {
      image = await createImageBitmap(await (await read(path, token)).blob());
      if (token.aborted) return;
      const t = level.tileSize;
      if (image.width === t && image.height === t) paint(image, x*t, y*t);
    } catch {
      // The preview still covers this part of the sphere if a tile is missing.
    } finally {
      image?.close();
      if (!token.aborted) { pending--; schedule(); }
    }
  }
  function error() {
    status.setAttribute("role", "alert");
    status.textContent = "No se pudo abrir el panorama. Comprueba la publicación y vuelve a cargar la página.";
  }
  async function show() {
    controller?.abort();
    controller = new AbortController();
    const token = signal = controller.signal;
    ready = false;
    toggle(false);
    loaded.clear();
    pending = 0;
    status.setAttribute("role", "status");
    status.textContent = "Cargando panorama…";
    scene = scenes[select.selectedIndex];
    root.querySelector("strong")!.textContent = scenes.length > 1 ? `360° · ${select.selectedIndex+1} / ${scenes.length}` : "360°";
    let preview: ImageBitmap | undefined;
    try {
      const limit = gl ? Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), Math.max(canvas.width, canvas.height) > 720 ? 4096 : 2048) : 2048;
      level = scene.levels.filter(l => l.cols * l.tileSize <= limit).pop()!;
      size = level.cols * level.tileSize;
      preview = await createImageBitmap(await (await read(scene.preview, token)).blob());
      if (token.aborted) return;
      paint(preview, 0, 0, true);
      ready = true;
      status.textContent = "Arrastra o usa las flechas para mirar alrededor";
      schedule();
    } catch {
      if (!token.aborted) error();
    } finally {
      preview?.close();
    }
  }
  function toggle(on: boolean) {
    spinning = on;
    lastTime = 0;
    spin.setAttribute("aria-pressed", String(on));
    spin.innerHTML = icon(on ? "M9 5v14m6-14v14" : "M8 5v14l11-7z");
    if (on) { status.textContent = ""; schedule(); }
  }
  function move(dx = 0, dy = 0, zoom = 0) {
    if (spinning) toggle(false);
    if (ready) status.textContent = "";
    yaw = (yaw + dx) % (2 * pi);
    pitch = Math.max(-pi/2, Math.min(pi/2, pitch + dy));
    fov = Math.max(30, Math.min(108, fov + zoom));
    schedule();
  }
  const points = new Map<number, [number,number]>();
  canvas.onpointerdown = e => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    points.set(e.pointerId, [e.clientX, e.clientY]);
    move();
  };
  canvas.onlostpointercapture = e => { points.delete(e.pointerId); };
  canvas.onpointermove = e => {
    const old = points.get(e.pointerId);
    if (!old) return;
    points.set(e.pointerId, [e.clientX, e.clientY]);
    if (points.size === 2) {
      const [x, y] = [...points.entries()].find(([id]) => id !== e.pointerId)![1];
      move(0, 0, (Math.hypot(x-old[0], y-old[1]) - Math.hypot(x-e.clientX, y-e.clientY)) * .18);
    } else {
      const scale = 2 * Math.tan(fov*pi/360) / Math.max(canvas.clientWidth, canvas.clientHeight);
      move((old[0]-e.clientX)*scale, (e.clientY-old[1])*scale);
    }
  };
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    move(0, 0, Math.sign(e.deltaY) * 4);
  }, { passive: false });
  const reset = () => move(-yaw, -pitch, 78 - fov);
  root.onkeydown = e => {
    if (e.target === select || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case "ArrowLeft": move(-.15); break;
      case "ArrowRight": move(.15); break;
      case "ArrowUp": move(0, .15); break;
      case "ArrowDown": move(0, -.15); break;
      case "+": case "=": move(0, 0, -8); break;
      case "-": move(0, 0, 8); break;
      case "Home": reset(); break;
      default: return;
    }
    e.preventDefault();
  };
  select.onchange = show;
  spin.onclick = () => { if (ready) toggle(!spinning); };
  minus.onclick = () => move(0, 0, 8);
  plus.onclick = () => move(0, 0, -8);
  center.onclick = reset;
  full.hidden = !document.fullscreenEnabled;
  full.onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await root.requestFullscreen();
    } catch { full.hidden = true; }
  };
  function resize() {
    const scale = Math.min(devicePixelRatio, (gl ? 2560 : 800) / Math.max(root.clientWidth, root.clientHeight, 1));
    canvas.width = Math.max(1, Math.round(root.clientWidth * scale));
    canvas.height = Math.max(1, Math.round(root.clientHeight * scale));
    schedule();
  }
  const scenes: Scene[] = [];
  async function init() {
    if (gl) setupGPU(gl);
    else if (!cpu) throw Error();
    resize();
    new ResizeObserver(resize).observe(root);
    const tour: Tour = await (await read("./manifest.json")).json();
    const text = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 160) : "";
    const safe = /^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.webp$/i;
    if (tour.version !== 1 || !Array.isArray(tour.scenes) || !tour.scenes.length || tour.scenes.length > 100) throw Error();
    for (const item of tour.scenes) {
      if (typeof item.preview !== "string" || !safe.test(item.preview) ||
          !Array.isArray(item.levels) || item.levels.length < 1 || item.levels.length > 2 ||
          !item.levels.every((l, i) => l.cols === 4 * (i+1) && l.rows === l.cols / 2 && l.tileSize === 512 &&
            typeof l.pattern === "string" && l.pattern.includes("{x}") && l.pattern.includes("{y}") &&
            safe.test(l.pattern.replace("{x}", "0").replace("{y}", "0")))) throw Error();
      scenes.push(item);
      select.add(new Option(text(item.title) || `Vista ${scenes.length}`, String(scenes.length - 1)));
    }
    select.hidden = scenes.length === 1;
    root.querySelector("h1")!.textContent = document.title = text(tour.title) || "Panorama 360°";
    const publisher = text(tour.publisher), contact = text(tour.contact);
    root.querySelector("address")!.textContent =
      [!publisher || !contact ? "Vista previa local" : "", publisher, contact].filter(Boolean).join(" · ");
    canvas.focus({ preventScroll: true });
    await show();
  }
  void init().catch(error);
}
