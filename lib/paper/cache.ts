import type { PaperPoints } from "./rasterize";

/**
 * Finished pages, kept in IndexedDB so a reload doesn't have to photograph
 * and convert every page again (that work is what made page loads lag).
 *
 * An entry is keyed by everything that affects how the page looks: the
 * rasterizer version, the page's CSS, its HTML (minus animation/inline state)
 * and its size. Change any of those and the page is simply redone.
 */

const DB_NAME = "paper-raster";
const STORE = "pages";
/** Bump when the rasterizer's output changes. */
const RASTER_VERSION = "r3";

function fnv1a(str: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

let cssSig: string | null = null;
/** Hash of every same-origin stylesheet's rules (computed once per load). */
function cssSignature() {
  if (cssSig) return cssSig;
  let text = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) text += rule.cssText;
    } catch {
      text += sheet.href ?? ""; // cross-origin: its URL is the best we have
    }
  }
  cssSig = fnv1a(text) + text.length.toString(36);
  return cssSig;
}

/** Cache key for a page root as it is laid out now. */
export function pageSignature(root: HTMLElement) {
  const html = root.innerHTML
    // Inline styles are animation state (framer-motion) or hover state;
    // data-paper-* are our own markers. Neither changes the photograph.
    .replace(/\sstyle="[^"]*"/g, "")
    .replace(/\sdata-paper-[a-z-]+(="[^"]*")?/g, "")
    // The About portrait's ASCII text scrambles for a moment after load;
    // its final text is fixed, so leave it out of the key.
    .replace(/(<pre\b[^>]*>)[\s\S]*?(<\/pre>)/g, "$1$2");
  return [RASTER_VERSION, cssSignature(), root.offsetWidth, root.offsetHeight, html.length, fnv1a(html)].join(":");
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null); // storage disabled: just don't cache
      }
    });
  }
  return dbPromise;
}

export async function cacheGet(key: string): Promise<PaperPoints | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      req.onsuccess = () => {
        const v = req.result as PaperPoints | undefined;
        const ok =
          v &&
          v.data instanceof Float32Array &&
          v.color instanceof Uint8Array &&
          v.data.length === v.count * 4 &&
          v.color.length === v.count * 4;
        resolve(ok ? { width: v.width, height: v.height, count: v.count, data: v.data, color: v.color } : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function cachePut(key: string, pts: PaperPoints) {
  const db = await openDb();
  if (!db) return;
  try {
    // put() structured-clones synchronously, so no copy is needed here.
    db.transaction(STORE, "readwrite")
      .objectStore(STORE)
      .put({ width: pts.width, height: pts.height, count: pts.count, data: pts.data, color: pts.color }, key);
  } catch {
    // Quota or storage errors: caching is only an optimisation.
  }
}

/** Drop every entry except the given keys (the pages as they are now). */
export async function cacheKeepOnly(keep: string[]) {
  const db = await openDb();
  if (!db) return;
  try {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result) if (!keep.includes(String(k))) store.delete(k);
    };
  } catch {
    // ignore
  }
}
