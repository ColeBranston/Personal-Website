import { getFontEmbedCSS, toCanvas } from "html-to-image";

/**
 * One page of the site turned into particles: just its ink (text, borders,
 * images). The faint background particles are a separate full-screen layer
 * drawn by the engine, so they don't scroll or travel with the page.
 *
 * `data` holds 4 floats per point: x, y (CSS px on the page), seed (0..1),
 * lum (0..1; negative for a solid dark point enclosed by ink, e.g. black
 * text on a coloured button — its magnitude is the surrounding brightness). `color` holds RGBA bytes per point (alpha = base opacity).
 */
export type PaperPoints = {
  width: number;
  height: number;
  count: number;
  data: Float32Array;
  color: Uint8Array;
};

const BG: [number, number, number] = [13, 13, 14]; // #0d0d0e
const INK_THRESHOLD = 0.115; // luminance above which a pixel becomes a point
const ENCLOSE = 3; // px: a dark pixel with ink this close on both sides is "inside" it
const TRANSPARENT_PX =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/**
 * Framer-motion leaves not-yet-revealed elements at `opacity: 0` / offset
 * transforms (whileInView). The live DOM is invisible in paper mode, so just
 * force everything to its final state before taking the picture.
 */
function settleAnimations(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
    if (el.style.opacity && el.style.opacity !== "1") el.style.opacity = "1";
    if (el.style.transform && el.style.transform !== "none") el.style.transform = "none";
  });
}

async function loadImages(root: HTMLElement) {
  const imgs = Array.from(root.querySelectorAll("img"));
  await Promise.all(
    imgs.map((img) => {
      if (img.loading === "lazy") img.loading = "eager";
      if (img.complete) return Promise.resolve();
      return new Promise<void>((resolve) => {
        img.addEventListener("load", () => resolve(), { once: true });
        img.addEventListener("error", () => resolve(), { once: true });
        setTimeout(resolve, 4000);
      });
    })
  );
}

let fontCSS: Promise<string> | null = null;

export async function rasterizePage(root: HTMLElement): Promise<PaperPoints> {
  settleAnimations(root);
  await loadImages(root);

  const width = root.offsetWidth;
  const height = root.offsetHeight;

  if (!fontCSS) {
    // Embed the page's web fonts once and reuse for every page.
    fontCSS = getFontEmbedCSS(root).catch(() => "");
  }

  // Off-screen pages are `visibility: hidden`, which children inherit and the
  // cloner copies, so lift it while capturing (the layer is opacity 0 anyway).
  const prevVisibility = root.style.visibility;
  root.style.visibility = "visible";
  root.classList.add("paper-capturing");
  // A hovered link shown "live" hides the rest of the page; not in the photo.
  const ghosting = root.classList.contains("paper-ghosting");
  root.classList.remove("paper-ghosting");
  const canvas = await toCanvas(root, {
    width,
    height,
    canvasWidth: width,
    canvasHeight: height,
    pixelRatio: 1,
    backgroundColor: `rgb(${BG.join(",")})`,
    fontEmbedCSS: await fontCSS,
    imagePlaceholder: TRANSPARENT_PX,
    cacheBust: false,
    // The live copy sits invisible inside a 3D transform; render it flat and visible.
    style: { opacity: "1", transform: "none", visibility: "visible", left: "0", top: "0" },
  }).finally(() => {
    root.style.visibility = prevVisibility;
    root.classList.remove("paper-capturing");
    if (ghosting) root.classList.add("paper-ghosting");
  });

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2d context");
  const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data; // throws if tainted

  const W = canvas.width;
  const H = canvas.height;
  const N = W * H;

  // Ink: anything brighter than the page background.
  const L = new Float32Array(N);
  const ink = new Uint8Array(N);
  for (let j = 0; j < N; j++) {
    L[j] = (0.2126 * px[j * 4] + 0.7152 * px[j * 4 + 1] + 0.0722 * px[j * 4 + 2]) / 255;
    if (L[j] > INK_THRESHOLD) ink[j] = 1;
  }

  // Dark pixels enclosed by ink (black letters on a purple button, dark bits
  // of a photo, letter counters) must be drawn too, as solid dark points:
  // otherwise they're holes and the background field shows through them,
  // breaking up the lettering. "Enclosed" = ink within ENCLOSE px on both
  // sides, horizontally or vertically. Distances via one scan per direction.
  const left = new Uint8Array(N).fill(255);
  const right = new Uint8Array(N).fill(255);
  const up = new Uint8Array(N).fill(255);
  const down = new Uint8Array(N).fill(255);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let last = -1;
    for (let x = 0; x < W; x++) {
      if (ink[row + x]) last = x;
      else if (last >= 0) left[row + x] = Math.min(255, x - last);
    }
    last = -1;
    for (let x = W - 1; x >= 0; x--) {
      if (ink[row + x]) last = x;
      else if (last >= 0) right[row + x] = Math.min(255, last - x);
    }
  }
  const lastY = new Int32Array(W).fill(-1);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const j = y * W + x;
      if (ink[j]) lastY[x] = y;
      else if (lastY[x] >= 0) up[j] = Math.min(255, y - lastY[x]);
    }
  lastY.fill(-1);
  for (let y = H - 1; y >= 0; y--)
    for (let x = 0; x < W; x++) {
      const j = y * W + x;
      if (ink[j]) lastY[x] = y;
      else if (lastY[x] >= 0) down[j] = Math.min(255, lastY[x] - y);
    }
  const enclosed = (j: number) =>
    (left[j] <= ENCLOSE && right[j] <= ENCLOSE) || (up[j] <= ENCLOSE && down[j] <= ENCLOSE);

  let count = 0;
  for (let j = 0; j < N; j++) if (ink[j] || enclosed(j)) count++;

  const data = new Float32Array(count * 4);
  const color = new Uint8Array(count * 4);
  let n = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const j = y * W + x;
      const isInk = ink[j] === 1;
      if (!isInk && !enclosed(j)) continue;
      const i = j * 4;
      const o = n * 4;
      data[o] = x + 0.5;
      data[o + 1] = y + 0.5;
      data[o + 2] = Math.random();
      color[o] = px[i];
      color[o + 1] = px[i + 1];
      color[o + 2] = px[i + 2];
      if (isInk) {
        data[o + 3] = L[j];
        color[o + 3] = Math.round(255 * Math.min(1, Math.max(0.35, (L[j] - 0.05) / 0.22)));
      } else {
        // Solid dark point. Stored as a negative brightness (the engine's
        // marker for "dark fill"), using the surrounding ink's brightness so
        // it lifts with its neighbours when the sheet is tilted.
        const horiz = left[j] <= ENCLOSE && right[j] <= ENCLOSE;
        const around = horiz
          ? Math.max(L[j - left[j]], L[j + right[j]])
          : Math.max(L[j - up[j] * W], L[j + down[j] * W]);
        data[o + 3] = -Math.max(0.01, around);
        color[o + 3] = 255;
      }
      n++;
    }
  }

  return { width, height, count, data, color };
}
