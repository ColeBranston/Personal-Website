import type { PaperPoints } from "./rasterize";

/**
 * Renders a page of the site as a sheet of particles floating in 3D.
 *
 * Everything per-point is computed in the vertex shader from static data
 * (page position, colour, seed) plus a handful of uniforms, so a page can be
 * hundreds of thousands of points: page-to-page morphs, cursor bulge, click
 * ripples, drift and depth are all closed-form functions of time.
 *
 * Turning the page doesn't dissolve into a cloud: every particle that is on
 * screen carries over. Each point of the new page is assigned a source point
 * on the old one (bright ink to bright ink, dark fill to dark fill, in
 * reading order) and flies
 * straight there, changing colour on the way; old points nobody carries just
 * fade where they are.
 *
 * Behind the page, a separate field of faint particles fills the window. It
 * is pinned to the screen (it never scrolls, stretches or flies off with the
 * page) and drifts in a steady breeze from the top-right.
 *
 * Projection deliberately mirrors CSS 3D: world = M · page, then
 * screen = centre + world.xy · D / (D − world.z), i.e. `perspective: D`.
 * `cssTransform()` hands the same M to the DOM so the live (invisible) page
 * sits exactly on top of the particles and stays clickable.
 */

export type PaperSettings = {
  wind: number; // 0..1  breeze through the background field
  splash: number; // 0..1  cursor / click strength
  depth: number; // 0..1  how far bright ink lifts off the sheet
  density: "sparse" | "dense";
  light: number; // 0 = true page colours, else index into LIGHTS
};

export const LIGHTS: { name: string; hex: string; rgb: [number, number, number] }[] = [
  { name: "true colour", hex: "conic-gradient(#a855f7,#5fd48a,#61afef,#e5c07b,#e5697b,#a855f7)", rgb: [1, 1, 1] },
  { name: "ink", hex: "#ecece8", rgb: [0.93, 0.93, 0.91] },
  { name: "violet", hex: "#a855f7", rgb: [0.72, 0.45, 1] },
  { name: "green", hex: "#5fd48a", rgb: [0.42, 0.88, 0.6] },
  { name: "blue", hex: "#61afef", rgb: [0.45, 0.74, 0.98] },
  { name: "amber", hex: "#e5c07b", rgb: [0.95, 0.8, 0.52] },
];

export const DEFAULT_SETTINGS: PaperSettings = {
  wind: 1,
  splash: 0.5,
  depth: 0.3,
  density: "dense",
  light: 0,
};

export const PERSPECTIVE = 1400;

/** Page-turn timing (seconds): each point's flight, and the stagger between points. */
const MORPH_DUR = 1.2;
const MORPH_SPREAD = 0.6;

/* -------------------------------- shaders -------------------------------- */

const VERT = `
precision highp float;
attribute vec4 a_d;   // page x, page y, seed, lum
attribute vec4 a_c;   // rgba, a = base alpha
attribute vec4 a_from;  // page turn: source page x, y, mode (0 fly, 1 in place, 2 fade in), source lum
attribute vec4 a_fromC; // page turn: source rgba
attribute float a_gone; // leaving page: 1 = nobody carries this point, so it fades out
uniform mat4 u_m;
uniform mat4 u_mPrev;     // the previous page's transform (where sources sit)
uniform vec2 u_center;
uniform vec2 u_res;
uniform float u_D;
uniform float u_dpr;
uniform float u_scale;
uniform float u_time;
uniform float u_dir;      // +1 arriving, -1 leaving, 0 settled, 2 = pure swarm (loader)
uniform float u_morph;    // 1 when arriving points fly in from the previous page
uniform float u_t;        // seconds since the transition started
uniform float u_dur;
uniform float u_spread;
uniform float u_tilt;     // 0 = lying flat (crisp reading), 1 = tilted
uniform float u_wind;     // breeze strength through the background field
uniform vec3 u_mouse;     // page x, page y, strength
uniform vec3 u_mousePx;   // screen x, y, strength (for the background field)
uniform vec4 u_hl;        // hovered card on this page: x0, y0, x1, y1 (page px)
uniform float u_hlK;      // 0..1 how far it has lifted
uniform vec4 u_mask;      // hovered link/button: the real element is shown here instead
uniform float u_maskOn;
uniform vec4 u_splash;    // page x, page y, seconds since, strength
uniform float u_depth;
uniform float u_push;
uniform vec3 u_light;
uniform float u_true;
uniform float u_sparse;
uniform int u_revN;
uniform vec4 u_revA[16];  // x0, y0, x1, y1 (page px)
uniform vec4 u_revB[16];  // start time (s), kind (0 rise, 1 pop), centre x, centre y
varying vec4 v_c;

float h1(float s) { return fract(sin(s * 91.345) * 43758.5453); }

// Background field (u_dir = 3): faint points spread over the whole window in
// screen space, blown toward the bottom-left by a steady breeze with slow
// gusts and a little flutter, wrapping at the edges so the flow never runs
// dry. Each point has a depth: nearer ones are bigger, brighter and faster.
void backgroundField() {
  float seed = a_d.z;
  float near = h1(seed * 3.7);
  float hsh = h1(seed * 9.1);
  vec2 span = u_res + 40.0;                     // wrap 20px past each edge
  vec2 q = a_d.xy * span - 20.0;
  float t = u_time;
  // Integral of a gusting speed g(t) = 0.75 + 0.35 sin(0.37t) + 0.2 sin(0.91t + 1.3)
  float G = 0.75 * t - 0.946 * cos(0.37 * t) - 0.22 * cos(0.91 * t + 1.3);
  vec2 dir = vec2(-0.82, 0.572);                // toward the bottom-left
  vec2 perp = vec2(-dir.y, dir.x);
  float speed = (16.0 + 40.0 * hsh) * (0.45 + 0.9 * near);   // px per second
  vec2 o = q + dir * speed * G * u_wind
             + perp * sin(t * 1.1 + hsh * 6.2831 + (q.x + q.y) * 0.004) * 9.0 * u_wind;
  o = mod(o + 20.0, span) - 20.0;
  // The cursor parts the field.
  vec2 dm = o - u_mousePx.xy;
  float f = exp(-dot(dm, dm) / (2.0 * 70.0 * 70.0)) * u_mousePx.z;
  o += normalize(dm + vec2(1e-3)) * f * 28.0 * (0.5 + near);
  gl_Position = vec4(o.x / u_res.x * 2.0 - 1.0, 1.0 - o.y / u_res.y * 2.0, 0.0, 1.0);
  gl_PointSize = max(1.0, u_dpr * (0.9 + 0.8 * near));
  vec3 c = u_true > 0.5 ? vec3(0.925, 0.925, 0.91) : u_light;
  v_c = vec4(c, 0.05 + 0.13 * near);
}

// Loading only: a slow vortex filling the window until the first page is ready.
vec3 swarm(float seed) {
  float r = 0.15 + 0.85 * sqrt(h1(seed * 3.1));
  float th = seed * 6.2831 * 17.0 + u_time * (0.35 + h1(seed * 5.7) * 0.7);
  float y = (h1(seed * 7.9) - 0.5) * u_res.y * 1.05 + sin(u_time * 1.3 + seed * 40.0) * 18.0;
  return vec3(cos(th) * r * u_res.x * 0.56, y, sin(th) * r * 420.0);
}

void main() {
  if (u_dir > 2.5) {
    backgroundField();
    return;
  }
  vec2 p = a_d.xy;
  float seed = a_d.z;
  // Negative brightness marks a solid dark point enclosed by ink (black text
  // on a coloured button); its magnitude is the surrounding brightness.
  float fill = a_d.w < 0.0 ? 1.0 : 0.0;
  float lum = abs(a_d.w);
  float ink = step(0.001, lum);
  float alpha = a_c.a;
  if (u_maskOn > 0.5 && p.x >= u_mask.x && p.x <= u_mask.z && p.y >= u_mask.y && p.y <= u_mask.w) {
    alpha = 0.0;
  }

  // Scroll-in reveals (the site's whileInView entrances, as particles):
  // kind 0 = fade + rise + slight grow (cards), kind 1 = spring pop (dots).
  for (int i = 0; i < 16; i++) {
    if (i >= u_revN) break;
    vec4 r = u_revA[i];
    if (p.x >= r.x && p.x <= r.z && p.y >= r.y && p.y <= r.w) {
      vec4 b = u_revB[i];
      float pr = clamp((u_time - b.x) / 0.55, 0.0, 1.0);
      if (b.y < 0.5) {
        float e = 1.0 - pow(1.0 - pr, 4.0);
        vec2 c = vec2((r.x + r.z) * 0.5, (r.y + r.w) * 0.5);
        p = c + (p - c) * (0.94 + 0.06 * e) + vec2(0.0, (1.0 - e) * 30.0);
        alpha *= e;
      } else {
        float q = pr - 1.0;
        float e = 1.0 + 2.70158 * q * q * q + 1.70158 * q * q;
        p = b.zw + (p - b.zw) * max(e, 0.0);
        alpha *= clamp(pr * 3.0, 0.0, 1.0);
      }
      break;
    }
  }

  // Ink stays locked to its pixel so text reads crisply: it only lifts off
  // the sheet (by brightness) once you tilt the paper.
  float z = lum * u_depth * 48.0 * u_tilt;

  // Every pixel of the page is a point, so anything that pulls neighbours
  // apart opens hairline gaps (they read as black lines). Displacements here
  // are smooth, and points grow by however much the sheet is stretched
  // locally so the surface stays closed.
  float grow = 1.0;

  // Hovered project card: lifts toward you and brightens, like its hover
  // state on the regular site. A uniform lift across the card can't tear it.
  if (u_hlK > 0.0 && p.x >= u_hl.x && p.x <= u_hl.z && p.y >= u_hl.y && p.y <= u_hl.w) {
    p.y -= 6.0 * u_hlK;
    z += 14.0 * u_hlK;
    alpha = min(1.0, alpha * (1.0 + 0.25 * u_hlK));
  }

  // Cursor: a soft lens. The sheet bulges toward you and magnifies a touch
  // around the pointer; the push is proportional to distance (zero at the
  // centre), so there's no tear at the pointer itself.
  vec2 dm = p - u_mouse.xy;
  float f = exp(-dot(dm, dm) / (2.0 * 62.0 * 62.0)) * u_mouse.z;
  p += dm * f * 0.05 * u_push;
  z += f * 17.5 * u_push;
  grow += f * 0.9 * u_push;

  // Click: a ripple runs outward across the sheet.
  if (u_splash.w > 0.0) {
    vec2 ds = p - u_splash.xy;
    float rs = length(ds);
    float dr = rs - u_splash.z * 640.0;
    float ring = exp(-dr * dr / (2.0 * 55.0 * 55.0));
    float w = ring * exp(-u_splash.z * 1.3) * u_splash.w;
    z += w * 110.0 * u_push;
    p += ds / (rs + 1e-3) * w * 12.0 * u_push;
    grow += w * 1.6 * u_push;
  }

  vec3 w = (u_m * vec4(p, z, 1.0)).xyz;
  vec3 mono = fill > 0.5 ? vec3(0.04) : u_light * (ink > 0.5 ? 0.3 + lum * 0.9 : 1.0);
  vec3 rgb = mix(mono, a_c.rgb, u_true);
  if (u_hlK > 0.0 && a_d.x >= u_hl.x && a_d.x <= u_hl.z && a_d.y >= u_hl.y && a_d.y <= u_hl.w) {
    rgb = min(vec3(1.0), rgb * (1.0 + 0.18 * u_hlK));
  }

  if (u_dir > 1.5) {
    w = swarm(seed);
    alpha = 0.55;
  } else if (u_dir != 0.0) {
    float delay = h1(seed * 5.3) * u_spread;
    float pr = clamp((u_t - delay) / u_dur, 0.0, 1.0);
    float e = pr < 0.5 ? 4.0 * pr * pr * pr : 1.0 - pow(2.0 - 2.0 * pr, 3.0) * 0.5;
    if (u_dir < 0.0) {
      // Leaving page: only points nobody carries are drawn; they fade in place.
      alpha *= a_gone * (1.0 - smoothstep(0.0, 0.55, pr));
      w.z += pr * 60.0 * h1(seed * 2.9);
    } else if (u_morph > 0.5) {
      if (a_from.z < 0.5) {
        // Fly from the source point on the previous page, lifting toward you
        // mid-flight, and take on the new colour as it lands.
        vec3 fw = (u_mPrev * vec4(a_from.xy, 0.0, 1.0)).xyz;
        float arc = sin(3.14159 * e);
        w = mix(fw, w, e);
        w.z += arc * (30.0 + 110.0 * h1(seed * 2.7));
        w.xy += arc * vec2(sin(seed * 40.0), cos(seed * 31.0)) * 12.0;
        float fl = a_from.w;
        vec3 fmono = fl < 0.0 ? vec3(0.04) : u_light * (fl > 0.001 ? 0.3 + fl * 0.9 : 1.0);
        vec3 frgb = mix(fmono, a_fromC.rgb, u_true);
        rgb = mix(frgb, rgb, e);
        alpha = mix(a_fromC.a, alpha, e);
      } else if (a_from.z > 1.5) {
        alpha *= e; // nothing to come from: appear in place
      }
      // mode 1: off screen at both ends, already in place
    } else {
      // First page of the visit gathers out of the loading swarm.
      w = mix(swarm(seed), w, e);
      alpha = mix(0.55, alpha, e);
    }
  }

  float k = u_D / max(u_D - w.z, 1.0);
  vec2 sc = u_center + w.xy * k;
  bool culled = w.z > u_D - 40.0 || (u_sparse > 0.5 && h1(seed * 13.7) > 0.45);
  gl_Position = culled ? vec4(2.0, 2.0, 0.0, 1.0)
                       : vec4(sc.x / u_res.x * 2.0 - 1.0, 1.0 - sc.y / u_res.y * 2.0, 0.0, 1.0);
  gl_PointSize = max(1.0, u_scale * u_dpr * k * grow * (u_sparse > 0.5 ? 1.6 : 1.02));

  v_c = vec4(rgb, alpha);
}`;

const FRAG = `
precision mediump float;
varying vec4 v_c;
void main() {
  gl_FragColor = vec4(v_c.rgb * v_c.a, v_c.a);
}`;

/* --------------------------------- math ---------------------------------- */

type Mat4 = Float32Array; // column-major

function mul(a: Mat4, b: Mat4): Mat4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  return o;
}
const ident = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function rotY(a: number) {
  const m = ident();
  const c = Math.cos(a);
  const s = Math.sin(a);
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}
function rotX(a: number) {
  const m = ident();
  const c = Math.cos(a);
  const s = Math.sin(a);
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}
function scale(s: number) {
  const m = ident();
  m[0] = m[5] = m[10] = s;
  return m;
}
function translate(x: number, y: number) {
  const m = ident();
  m[12] = x;
  m[13] = y;
  return m;
}

/* -------------------------------- engine --------------------------------- */

type PageBuf = {
  data: WebGLBuffer;
  color: WebGLBuffer;
  count: number;
  width: number;
  height: number;
  cpu: PaperPoints; // kept to pair points up when the page turns
};

type Morph = {
  page: number;
  prevPage: number;
  from: WebGLBuffer; // per point of `page`
  fromC: WebGLBuffer;
  gone: WebGLBuffer; // per point of `prevPage`
  count: number;
  prevCount: number;
};

export type ViewState = {
  css: string;
  scroll: number; // page y at the top of the viewport
  maxScroll: number;
  viewH: number; // viewport height in page px
  pull: number; // overscroll past either end, screen px (− = above the top)
  transitioning: boolean;
};

/** A region of a page that assembles when it scrolls into view. */
export type Reveal = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  kind: 0 | 1; // 0 rise (cards), 1 pop (dots)
  amount: number; // share of the region that must be visible to trigger
  start: number; // seconds (performance clock); Infinity = not yet
};

export class PaperEngine {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private aD: number;
  private aC: number;
  private aFrom: number;
  private aFromC: number;
  private aGone: number;
  private morph: Morph | null = null;
  private pages = new Map<number, PageBuf>();
  private loader: PageBuf;
  private field: PageBuf | null = null; // full-screen background particles
  private raf = 0;
  private dpr = 1;
  private w = 0;
  private h = 0;

  settings: PaperSettings = { ...DEFAULT_SETTINGS };
  paperWidth = 1000;
  /** Live DOM heights per page (known before a page has been rasterized). */
  heights: number[] = [];
  /** Hide the loading swarm (e.g. when the DOM is shown instead of particles). */
  hideLoader = false;
  /** Scroll-in reveal regions per page. */
  reveals = new Map<number, Reveal[]>();
  /** Overscroll past the ends of the page, in screen px; decays when idle. */
  pull = 0;
  private pullLock = 0;
  current = 0;
  private prev: { page: number; m: Mat4; scroll: number; viewH: number } | null = null;
  private tStart = -1e9;

  // camera / interaction
  private yaw = 0;
  private pitch = 0;
  private vYaw = 0;
  private vPitch = 0;
  private zoom = 1;
  private zoomTarget = 1;
  scrollTarget = 0;
  private scroll = 0;
  private lastTouch = -1e9;
  private dragging = false;
  private mouse = { x: 0, y: 0, k: 0, on: false };
  private mousePx = { x: 0, y: 0, k: 0, on: false };
  private hl: { page: number; x0: number; y0: number; x1: number; y1: number } | null = null;
  private hlOn = false;
  private hlK = 0;
  private mask: { page: number; x0: number; y0: number; x1: number; y1: number } | null = null;
  private splashAt: { x: number; y: number; t: number } | null = null;
  private m: Mat4 = ident();

  onView?: (v: ViewState) => void;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl", { premultipliedAlpha: true, antialias: false, alpha: true });
    if (!gl) throw new Error("WebGL unavailable");
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.bindAttribLocation(prog, 0, "a_d"); // attribute 0 must always be an array
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
    gl.useProgram(prog);
    this.prog = prog;
    for (const n of [
      "m", "mPrev", "morph", "center", "res", "D", "dpr", "scale", "time", "dir", "t", "dur", "spread", "tilt", "wind",
      "mouse", "mousePx", "hl", "hlK", "mask", "maskOn", "splash", "depth", "push", "light", "true", "sparse", "revN", "revA", "revB",
    ])
      this.loc[n] = gl.getUniformLocation(prog, `u_${n}`);
    this.aD = gl.getAttribLocation(prog, "a_d");
    this.aC = gl.getAttribLocation(prog, "a_c");
    this.aFrom = gl.getAttribLocation(prog, "a_from");
    this.aFromC = gl.getAttribLocation(prog, "a_fromC");
    this.aGone = gl.getAttribLocation(prog, "a_gone");
    gl.enableVertexAttribArray(this.aD);
    gl.enableVertexAttribArray(this.aC);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    // Loader: a free-floating swarm shown until the first page is ready.
    const n = 26000;
    const d = new Float32Array(n * 4);
    const c = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      d[i * 4 + 2] = Math.random();
      c.set([236, 236, 232, 160], i * 4);
    }
    this.loader = this.upload({ width: 0, height: 0, count: n, data: d, color: c });
    this.resize();
  }

  private upload(p: PaperPoints): PageBuf {
    const gl = this.gl;
    const data = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, data);
    gl.bufferData(gl.ARRAY_BUFFER, p.data, gl.STATIC_DRAW);
    const color = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, color);
    gl.bufferData(gl.ARRAY_BUFFER, p.color, gl.STATIC_DRAW);
    return { data, color, count: p.count, width: p.width, height: p.height, cpu: p };
  }

  setPage(i: number, p: PaperPoints) {
    const old = this.pages.get(i);
    if (old) {
      this.gl.deleteBuffer(old.data);
      this.gl.deleteBuffer(old.color);
    }
    const first = !this.pages.has(i);
    if (this.morph && (this.morph.page === i || this.morph.prevPage === i)) this.clearMorph();
    this.pages.set(i, this.upload(p));
    if (first && i === this.current) {
      this.tStart = performance.now();
      // Turned to a page that wasn't ready yet: carry the old page over now.
      // Otherwise it's the first page of the visit: gather out of the loader.
      if (this.prev && this.pages.has(this.prev.page)) this.buildMorph();
      else this.prev = null;
    }
  }

  hasPage(i: number) {
    return this.pages.has(i);
  }

  pointCount(i: number) {
    return this.pages.get(i)?.count ?? 0;
  }

  /** Turn to page `i`, landing at page y `target` (or its end). */
  show(i: number, target: number | "end" = 0) {
    if (i === this.current) return;
    this.prev = { page: this.current, m: this.m, scroll: this.scroll, viewH: this.h / this.scale };
    this.current = i;
    const b = this.bounds();
    const y = target === "end" ? b.max : Math.max(b.min, Math.min(b.max, target - this.anchorOffset()));
    this.scroll = this.scrollTarget = y;
    this.tStart = performance.now();
    this.pull = 0;
    this.pullLock = this.tStart + (MORPH_DUR + MORPH_SPREAD) * 1000 - 300;

    // Cards already on screen where we land don't wait to "scroll in";
    // the arriving particles form them directly.
    const regs = this.reveals.get(i);
    if (regs) {
      const bot = y + b.view;
      for (const r of regs) {
        const vis = Math.max(0, Math.min(bot, r.y1) - Math.max(y, r.y0)) / Math.max(1, r.y1 - r.y0);
        if (r.start === Infinity && vis >= r.amount) r.start = this.tStart / 1000 - 10;
      }
    }
    this.buildMorph();
  }

  private anchorOffset() {
    return (this.w < 1024 ? 64 : 110) / this.scale;
  }

  private clearMorph() {
    const m = this.morph;
    if (!m) return;
    this.gl.deleteBuffer(m.from);
    this.gl.deleteBuffer(m.fromC);
    this.gl.deleteBuffer(m.gone);
    this.morph = null;
  }

  /**
   * Pair up particles across the page turn. Points visible on the new page
   * take a source among the points that were visible on the old page, ink
   * from ink and dark fill from dark fill, in reading order (rasters are row-major, so
   * array order already is reading order). Extra new points share sources;
   * old points left without a carrier are flagged to fade out.
   */
  private buildMorph() {
    this.clearMorph();
    const prev = this.prev;
    if (!prev) return;
    const A = this.pages.get(prev.page);
    const B = this.pages.get(this.current);
    if (!A || !B) return;
    const a = A.cpu;
    const bp = B.cpu;
    const margin = 0.15;

    const visible = (pts: PaperPoints, top: number, view: number) => {
      const lo = top - view * margin;
      const hi = top + view * (1 + margin);
      const ink: number[] = [];
      const fill: number[] = []; // solid dark points enclosed by ink
      const d = pts.data;
      for (let i = 0; i < pts.count; i++) {
        const y = d[i * 4 + 1];
        if (y < lo || y > hi) continue;
        (d[i * 4 + 3] > 0 ? ink : fill).push(i);
      }
      return { ink, fill };
    };
    const va = visible(a, prev.scroll, prev.viewH);
    const vb = visible(bp, this.scroll, this.h / this.scale);

    const from = new Float32Array(bp.count * 4);
    const fromC = new Uint8Array(bp.count * 4);
    const gone = new Uint8Array(a.count);
    // Default: off screen at both ends, already in place.
    for (let i = 0; i < bp.count; i++) from[i * 4 + 2] = 1;

    for (const kind of ["ink", "fill"] as const) {
      const src = va[kind];
      const dst = vb[kind];
      if (!dst.length) {
        for (const j of src) gone[j] = 1;
        continue;
      }
      if (!src.length) {
        for (const i of dst) from[i * 4 + 2] = 2; // nothing to come from: appear in place
        continue;
      }
      const used = dst.length < src.length ? new Uint8Array(src.length) : null;
      for (let r = 0; r < dst.length; r++) {
        const k = Math.floor((r * src.length) / dst.length);
        const j = src[k];
        const i = dst[r];
        if (used) used[k] = 1;
        from[i * 4] = a.data[j * 4];
        from[i * 4 + 1] = a.data[j * 4 + 1];
        from[i * 4 + 2] = 0;
        from[i * 4 + 3] = a.data[j * 4 + 3];
        fromC[i * 4] = a.color[j * 4];
        fromC[i * 4 + 1] = a.color[j * 4 + 1];
        fromC[i * 4 + 2] = a.color[j * 4 + 2];
        fromC[i * 4 + 3] = a.color[j * 4 + 3];
      }
      if (used) for (let k = 0; k < src.length; k++) if (!used[k]) gone[src[k]] = 1;
    }

    const gl = this.gl;
    const buf = (arr: ArrayBufferView) => {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      return b;
    };
    this.morph = {
      page: this.current,
      prevPage: prev.page,
      from: buf(from),
      fromC: buf(fromC),
      gone: buf(gone),
      count: bp.count,
      prevCount: a.count,
    };
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = window.innerWidth;
    this.h = window.innerHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.buildField();
  }

  /** (Re)build the background field: positions are 0..1 of the window. */
  private buildField() {
    if (this.field) {
      this.gl.deleteBuffer(this.field.data);
      this.gl.deleteBuffer(this.field.color);
    }
    const n = Math.round(Math.max(8000, Math.min(90000, (this.w * this.h) / 26)));
    const d = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      d[i * 4] = Math.random();
      d[i * 4 + 1] = Math.random();
      d[i * 4 + 2] = Math.random();
    }
    this.field = this.upload({ width: 0, height: 0, count: n, data: d, color: new Uint8Array(n * 4) });
  }

  /* ---- input ---- */
  private baseScale() {
    return Math.min(1, this.w / this.paperWidth);
  }
  get scale() {
    return this.baseScale() * this.zoom;
  }
  private bounds() {
    const s = this.scale;
    const H = this.heights[this.current] ?? this.pages.get(this.current)?.height ?? this.h;
    // Full-bleed: the sheet's top edge is the window's top edge. A frame
    // shorter than the window sits centred in it instead (and is then at both
    // ends at once, so scrolling either way turns the page).
    const view = this.h / s;
    if (H < view) {
      const centred = (H - view) / 2;
      return { min: centred, max: centred, view };
    }
    return { min: 0, max: H - view, view };
  }
  /**
   * Scroll the sheet. Scrolling past either end builds up `pull` (returned),
   * which the deck uses to turn the page. Right after a turn, trackpad
   * momentum is ignored so one flick can't skip two pages.
   */
  scrollBy(dy: number): number {
    const b = this.bounds();
    const want = this.scrollTarget + dy / this.scale;
    const clamped = Math.max(b.min, Math.min(b.max, want));
    this.scrollTarget = clamped;
    const now = performance.now();
    if (now < this.pullLock) {
      this.pullLock = Math.min(this.tStart + 2500, Math.max(this.pullLock, now + 250));
      this.pull = 0;
      return 0;
    }
    const over = (want - clamped) * this.scale;
    if (over !== 0) this.pull += over;
    else if (dy !== 0 && Math.sign(dy) !== Math.sign(this.pull)) this.pull = 0;
    return this.pull;
  }
  get transitioning() {
    return (performance.now() - this.tStart) / 1000 < MORPH_DUR + MORPH_SPREAD;
  }
  scrollToPageY(y: number, instant = false) {
    const b = this.bounds();
    this.scrollTarget = Math.max(b.min, Math.min(b.max, y - this.anchorOffset()));
    if (instant) this.scroll = this.scrollTarget;
  }
  rotateBy(dx: number, dy: number) {
    // Momentum is capped so a fast flick tilts the sheet rather than flipping it.
    const cap = 0.035;
    this.vYaw = Math.max(-cap, Math.min(cap, dx * 0.005));
    this.vPitch = Math.max(-cap, Math.min(cap, -dy * 0.005));
    // The drag itself follows the pointer 1:1; only the coast afterwards is capped.
    this.yaw += dx * 0.005;
    this.pitch = Math.max(-1.3, Math.min(1.3, this.pitch - dy * 0.005));
    this.lastTouch = performance.now();
  }
  setDragging(on: boolean) {
    this.dragging = on;
    if (!on) this.lastTouch = performance.now();
  }
  zoomBy(f: number) {
    this.zoomTarget = Math.max(0.35, Math.min(2.5, this.zoomTarget * f));
    this.lastTouch = performance.now();
  }
  /** Lift a card (page px rect) on `page`, or let the current one settle (null). */
  setHighlight(page: number, rect: { x0: number; y0: number; x1: number; y1: number } | null) {
    if (!rect) {
      this.hlOn = false;
      return;
    }
    const same = this.hl && this.hl.page === page && this.hl.x0 === rect.x0 && this.hl.y0 === rect.y0;
    if (!same) {
      this.hl = { page, ...rect };
      this.hlK = 0;
    }
    this.hlOn = true;
  }

  /**
   * Hide this page's particles inside a rect (page px) because the real DOM
   * element is being shown there instead (hovered links/buttons), or clear it.
   */
  setMask(page: number, rect: { x0: number; y0: number; x1: number; y1: number } | null) {
    this.mask = rect ? { page, ...rect } : null;
  }

  /** A small self-tilt that settles back flat: shows first-time visitors the sheet is 3D. */
  nudge() {
    this.vYaw = 0.012;
    this.vPitch = 0.004;
    this.lastTouch = performance.now();
  }
  reset() {
    this.yaw = this.pitch = this.vYaw = this.vPitch = 0;
    this.zoomTarget = 1;
  }
  pointer(sx: number, sy: number, on: boolean) {
    this.mousePx.on = on;
    if (on) {
      this.mousePx.x = sx;
      this.mousePx.y = sy;
    }
    const hit = on ? this.raycast(sx, sy) : null;
    this.mouse.on = Boolean(hit);
    if (hit) {
      this.mouse.x = hit[0];
      this.mouse.y = hit[1];
    }
  }
  splash(sx: number, sy: number) {
    const hit = this.raycast(sx, sy);
    if (hit) this.splashAt = { x: hit[0], y: hit[1], t: performance.now() };
  }

  /** Screen point → page coordinates on the sheet (or null if it misses). */
  private raycast(sx: number, sy: number): [number, number] | null {
    const m = this.m;
    const D = PERSPECTIVE;
    const qx = sx - this.w / 2;
    const qy = sy - this.h / 2;
    // Solve o + u·ex + v·ey = C + t·(q − C), C = (0,0,D), q = (qx,qy,0).
    const ex = [m[0], m[1], m[2]];
    const ey = [m[4], m[5], m[6]];
    const o = [m[12], m[13], m[14]];
    const dir = [qx, qy, -D];
    const rhs = [-o[0], -o[1], D - o[2]];
    // [ex ey -dir] · [u v t]^T = rhs
    const A = [
      [ex[0], ey[0], -dir[0]],
      [ex[1], ey[1], -dir[1]],
      [ex[2], ey[2], -dir[2]],
    ];
    const det3 = (M: number[][]) =>
      M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) -
      M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) +
      M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
    const det = det3(A);
    if (Math.abs(det) < 1e-9) return null;
    const col = (j: number) => A.map((row, r) => row.map((v, c) => (c === j ? rhs[r] : v)));
    const u = det3(col(0)) / det;
    const v = det3(col(1)) / det;
    const page = this.pages.get(this.current);
    if (!page || u < -40 || v < -40 || u > page.width + 40 || v > page.height + 40) return null;
    return [u, v];
  }

  cssTransform() {
    return `translate(${this.w / 2}px, ${this.h / 2}px) matrix3d(${Array.from(this.m).join(",")})`;
  }

  /* ---- loop ---- */
  start() {
    const frame = (now: number) => {
      this.raf = requestAnimationFrame(frame);
      this.draw(now);
    };
    this.raf = requestAnimationFrame(frame);
  }
  stop() {
    cancelAnimationFrame(this.raf);
  }

  private last = performance.now();

  private draw(now: number) {
    const gl = this.gl;
    const dt = Math.min(3, (now - this.last) / 16.67);
    this.last = now;
    const st = this.settings;

    // Camera: inertia while free, then ease back flat so the page stays readable.
    if (!this.dragging) {
      this.yaw += this.vYaw * dt;
      this.pitch = Math.max(-1.3, Math.min(1.3, this.pitch + this.vPitch * dt));
      this.vYaw *= Math.pow(0.92, dt);
      this.vPitch *= Math.pow(0.92, dt);
      if (now - this.lastTouch > 1400) {
        const k = 1 - Math.pow(0.965, dt);
        this.yaw += (0 - this.yaw) * k;
        this.pitch += (0 - this.pitch) * k;
      }
    }
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.pow(0.85, dt));
    const b = this.bounds();
    this.scrollTarget = Math.max(b.min, Math.min(b.max, this.scrollTarget));
    this.scroll += (this.scrollTarget - this.scroll) * (1 - Math.pow(0.8, dt));

    const s = this.scale;
    this.pull *= Math.pow(0.95, dt);
    if (Math.abs(this.pull) < 0.5) this.pull = 0;
    // Rubber band: the sheet gives a little as you pull past its end.
    const rubber = Math.sign(this.pull) * Math.min(Math.abs(this.pull) * 0.35, 140);
    const pivotX = this.paperWidth / 2;
    const pivotY = this.scroll + (this.h / 2 + rubber) / s;

    // Trigger reveals for whatever has scrolled into view on the current page.
    const regs = this.reveals.get(this.current);
    if (regs && this.pages.has(this.current)) {
      const top = this.scroll;
      const bot = this.scroll + this.h / s;
      for (const r of regs) {
        if (r.start !== Infinity) continue;
        const vis = Math.max(0, Math.min(bot, r.y1) - Math.max(top, r.y0)) / Math.max(1, r.y1 - r.y0);
        if (vis >= r.amount) r.start = now / 1000;
      }
    }
    this.m = mul(rotX(this.pitch), mul(rotY(this.yaw), mul(scale(s), translate(-pivotX, -pivotY))));

    this.mouse.k += ((this.mouse.on && !this.dragging ? 1 : 0) - this.mouse.k) * (1 - Math.pow(0.85, dt));
    this.mousePx.k += ((this.mousePx.on ? 1 : 0) - this.mousePx.k) * (1 - Math.pow(0.85, dt));
    this.hlK += ((this.hlOn && !this.dragging ? 1 : 0) - this.hlK) * (1 - Math.pow(0.8, dt));

    this.onView?.({
      css: this.cssTransform(),
      scroll: this.scroll,
      maxScroll: b.max,
      viewH: b.view,
      pull: this.pull,
      transitioning: this.prev !== null || this.transitioning,
    });

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const L = this.loc;
    gl.uniform2f(L.center, this.w / 2, this.h / 2);
    gl.uniform2f(L.res, this.w, this.h);
    gl.uniform1f(L.D, PERSPECTIVE);
    gl.uniform1f(L.dpr, this.dpr);
    gl.uniform1f(L.scale, s);
    gl.uniform1f(L.time, now / 1000);
    gl.uniform1f(L.tilt, Math.min(1, (Math.abs(this.yaw) + Math.abs(this.pitch)) * 5));
    gl.uniform1f(L.wind, st.wind);
    gl.uniform1f(L.depth, st.depth);
    gl.uniform1f(L.push, 0.15 + st.splash * 1.7);
    const light = LIGHTS[st.light] ?? LIGHTS[0];
    gl.uniform3fv(L.light, light.rgb);
    gl.uniform1f(L.true, st.light === 0 ? 1 : 0);
    gl.uniform1f(L.sparse, st.density === "sparse" ? 1 : 0);
    gl.uniform3f(L.mouse, this.mouse.x, this.mouse.y, this.mouse.k);
    gl.uniform3f(L.mousePx, this.mousePx.x, this.mousePx.y, this.mousePx.k);
    const sp = this.splashAt;
    const since = sp ? (now - sp.t) / 1000 : 99;
    if (since > 3.5) this.splashAt = null;
    gl.uniform4f(L.splash, sp?.x ?? 0, sp?.y ?? 0, since, sp ? 1 : 0);

    const t = (now - this.tStart) / 1000;
    const inTransition = t < MORPH_DUR + MORPH_SPREAD + 0.05;
    gl.uniform1f(L.t, t);
    gl.uniform1f(L.dur, MORPH_DUR);
    gl.uniform1f(L.spread, MORPH_SPREAD);

    const revA = new Float32Array(64);
    const revB = new Float32Array(64);
    const drawBuf = (
      buf: PageBuf,
      dir: number,
      m: Mat4,
      pageIdx = -1,
      morph: Morph | null = null,
      role: "in" | "out" | null = null
    ) => {
      const regs = (pageIdx >= 0 && this.reveals.get(pageIdx)) || [];
      const n = Math.min(16, regs.length);
      for (let i = 0; i < n; i++) {
        const r = regs[i];
        revA.set([r.x0, r.y0, r.x1, r.y1], i * 4);
        revB.set([r.start === Infinity ? 1e9 : r.start, r.kind, (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2], i * 4);
      }
      gl.uniform1i(L.revN, n);
      if (n) {
        gl.uniform4fv(L.revA, revA);
        gl.uniform4fv(L.revB, revB);
      }
      gl.uniformMatrix4fv(L.m, false, m);
      gl.uniformMatrix4fv(L.mPrev, false, this.prev?.m ?? m);
      gl.uniform1f(L.dir, dir);
      gl.uniform1f(L.morph, role === "in" && morph ? 1 : 0);
      const hl = this.hl && this.hl.page === pageIdx ? this.hl : null;
      gl.uniform4f(L.hl, hl?.x0 ?? 0, hl?.y0 ?? 0, hl?.x1 ?? 0, hl?.y1 ?? 0);
      gl.uniform1f(L.hlK, hl ? this.hlK : 0);
      const mk = this.mask && this.mask.page === pageIdx && dir >= 0 ? this.mask : null;
      gl.uniform4f(L.mask, mk?.x0 ?? 0, mk?.y0 ?? 0, mk?.x1 ?? 0, mk?.y1 ?? 0);
      gl.uniform1f(L.maskOn, mk ? 1 : 0);

      // Per-turn pairing data: arriving points read their source, leaving
      // points read whether anyone carries them. Constants otherwise.
      if (role === "in" && morph) {
        gl.enableVertexAttribArray(this.aFrom);
        gl.bindBuffer(gl.ARRAY_BUFFER, morph.from);
        gl.vertexAttribPointer(this.aFrom, 4, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(this.aFromC);
        gl.bindBuffer(gl.ARRAY_BUFFER, morph.fromC);
        gl.vertexAttribPointer(this.aFromC, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      } else {
        gl.disableVertexAttribArray(this.aFrom);
        gl.vertexAttrib4f(this.aFrom, 0, 0, 1, 0);
        gl.disableVertexAttribArray(this.aFromC);
        gl.vertexAttrib4f(this.aFromC, 0, 0, 0, 0);
      }
      if (role === "out" && morph) {
        gl.enableVertexAttribArray(this.aGone);
        gl.bindBuffer(gl.ARRAY_BUFFER, morph.gone);
        gl.vertexAttribPointer(this.aGone, 1, gl.UNSIGNED_BYTE, true, 0, 0);
      } else {
        gl.disableVertexAttribArray(this.aGone);
        gl.vertexAttrib1f(this.aGone, 0);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, buf.data);
      gl.vertexAttribPointer(this.aD, 4, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.color);
      gl.vertexAttribPointer(this.aC, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.drawArrays(gl.POINTS, 0, buf.count);
    };

    // The background field first, pinned to the window behind everything.
    if (this.field) drawBuf(this.field, 3, this.m);

    const cur = this.pages.get(this.current);
    const prev = this.prev;
    const prevBuf = prev ? this.pages.get(prev.page) : undefined;

    if (!cur) {
      // Turned to a page that isn't ready yet: hold the old one (or the loader).
      if (prev && prevBuf) drawBuf(prevBuf, 0, prev.m, prev.page);
      else if (!this.hideLoader) drawBuf(this.loader, 2, this.m);
      return;
    }
    if (!inTransition) {
      if (prev) {
        this.prev = null;
        this.clearMorph();
      }
      drawBuf(cur, 0, this.m, this.current);
      return;
    }
    if (!prev) {
      // First page of the visit: gather out of the loading swarm.
      drawBuf(cur, 1, this.m, this.current);
      return;
    }
    const morph =
      this.morph &&
      prevBuf &&
      this.morph.page === this.current &&
      this.morph.prevPage === prev.page &&
      this.morph.count === cur.count &&
      this.morph.prevCount === prevBuf.count
        ? this.morph
        : null;
    if (morph && prevBuf) {
      drawBuf(prevBuf, -1, prev.m, prev.page, morph, "out");
      drawBuf(cur, 1, this.m, this.current, morph, "in");
    } else {
      drawBuf(cur, 0, this.m, this.current);
    }
  }

  dispose() {
    this.stop();
    this.clearMorph();
    const gl = this.gl;
    for (const p of [...this.pages.values(), this.loader, ...(this.field ? [this.field] : [])]) {
      gl.deleteBuffer(p.data);
      gl.deleteBuffer(p.color);
    }
    gl.deleteProgram(this.prog);
  }
}
