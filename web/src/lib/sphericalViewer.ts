// Draw a rectilinear window onto the stitched panorama. A single oversized
// triangle covers the viewport, so no sphere mesh or vertex buffer is needed.
const vertex = `#version 300 es
out vec2 screen;
void main() {
  screen = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(screen, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 screen;
out vec4 pixel;
uniform sampler2D panorama;
uniform vec2 angles;
uniform float heightOverWidth;
const float PI = 3.141592653589793;
void main() {
  // 90° horizontal field of view. Pitch the ray before turning around the
  // world's vertical axis. A DOM video texture has its top row at v=0.
  vec3 ray = normalize(vec3(screen.x, screen.y * heightOverWidth, 1.0));
  float s = sin(angles.y), c = cos(angles.y);
  float up = ray.y * c + ray.z * s;
  float forward = ray.z * c - ray.y * s;
  float lon = atan(ray.x, forward) + angles.x;
  float lat = asin(clamp(up, -1.0, 1.0));
  pixel = texture(panorama, vec2(0.5 + lon / (2.0 * PI), 0.5 - lat / PI));
}`;

export function createSphericalView(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", { alpha: false, depth: false, antialias: false });
  if (!gl) return softwareView(canvas);
  const program = gl.createProgram();
  const texture = gl.createTexture();
  const dispose = () => {
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(null);
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
  };
  try {
    if (!program || !texture) throw new Error("WebGL allocation failed");
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Shader allocation failed");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("Projection shader unavailable");
    gl.useProgram(program);
    const angles = gl.getUniformLocation(program, "angles");
    const aspect = gl.getUniformLocation(program, "heightOverWidth");
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    let initialized = false;
    return {
      maxDimension: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
      dispose,
      upload(video: HTMLVideoElement) {
        if (video.videoWidth > limit) throw new Error("Panorama exceeds texture size");
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        if (!initialized && gl.getError() !== gl.NO_ERROR) throw new Error("Video texture unavailable");
        initialized = true;
      },
      draw(yaw: number, pitch: number) {
        if (!initialized || !canvas.width || !canvas.height) return;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform1f(aspect, canvas.height / canvas.width);
        gl.uniform2f(angles, yaw, pitch);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Some embedded browsers disable WebGL. Keep the CPU preview small and
// reuse the ray-to-texel map until the viewport or viewing direction changes.
function softwareView(canvas: HTMLCanvasElement) {
  const output = canvas.getContext("2d", { alpha: false });
  const texture = document.createElement("canvas");
  texture.width = 1536;
  texture.height = 768;
  const source = texture.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!output || !source) throw new Error("Canvas unavailable");
  let pixels: Uint32Array | undefined;
  let frame: ImageData | undefined;
  let indices = new Uint32Array(0);
  let lastYaw = NaN, lastPitch = NaN;
  return {
    maxDimension: 640,
    dispose() {
      texture.width = texture.height = 0;
      pixels = frame = undefined;
    },
    upload(video: HTMLVideoElement) {
      source.drawImage(video, 0, 0, texture.width, texture.height);
      pixels = new Uint32Array(source.getImageData(0, 0, texture.width, texture.height).data.buffer);
    },
    draw(yaw: number, pitch: number) {
      const { width, height } = canvas;
      if (!pixels || !width || !height) return;
      if (!frame || width !== frame.width || height !== frame.height) {
        frame = output.createImageData(width, height);
        indices = new Uint32Array(width * height);
        lastYaw = NaN;
      }
      if (lastYaw !== yaw || lastPitch !== pitch) {
        const sin = Math.sin(pitch), cos = Math.cos(pitch);
        for (let y = 0; y < height; y++) {
          const dy = (height - 2 * y - 1) / width;
          const up = dy * cos + sin, forward = cos - dy * sin;
          for (let x = 0; x < width; x++) {
            const dx = (2 * x + 1 - width) / width;
            const lon = Math.atan2(dx, forward) + yaw;
            const lat = Math.atan2(up, Math.sqrt(dx * dx + forward * forward));
            const u = 0.5 + lon / (2 * Math.PI);
            const tx = Math.floor((u - Math.floor(u)) * texture.width);
            const ty = Math.min(texture.height - 1, Math.floor((0.5 - lat / Math.PI) * texture.height));
            indices[y * width + x] = ty * texture.width + tx;
          }
        }
        lastYaw = yaw;
        lastPitch = pitch;
      }
      const dest = new Uint32Array(frame.data.buffer);
      for (let i = 0; i < dest.length; i++) dest[i] = pixels[indices[i]];
      output.putImageData(frame, 0, 0);
    },
  };
}
