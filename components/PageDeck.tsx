"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Github, Hand, Linkedin, Mail, Maximize2, Minimize2 } from "lucide-react";
import {
  DEFAULT_SETTINGS,
  LIGHTS,
  PERSPECTIVE,
  PaperEngine,
  type PaperSettings,
  type Reveal,
  type ViewState,
} from "@/lib/paper/engine";
import { rasterizePage, type PaperPoints } from "@/lib/paper/rasterize";
import { cacheGet, cacheKeepOnly, cachePut, pageSignature } from "@/lib/paper/cache";
import { ABOUT_ME_ASCII } from "@/lib/aboutArt";
import PaperInstructions from "./PaperInstructions";
import { withAlpha } from "@/lib/color";

export type DeckPage = {
  key: string;
  label: string;
  content: ReactNode;
};

export type DeckBrand = {
  name: string;
  role: string;
  email: string;
  linkedin?: string;
  github?: string;
};

const tracked = "font-mono uppercase tracking-[0.3em]";
const pad = (i: number) => String(i + 1).padStart(2, "0");
/** Screen px of overscroll past a page's end that turns the page. */
const PULL_TURN = 320;
const END = "\u0000end";
/** The how-to line in the top-left status, once the pages are ready. */
const INSTRUCTIONS = "drag to tilt · click to ripple · scroll to read";
/** Set once a visitor has dragged the sheet, so the hint doesn't come back. */
const HINT_KEY = "paper-hint-dragged";

/** The sheet spans the whole window, edge to edge. */
function paperWidthFor(vw: number) {
  return vw;
}

function isTyping(el: EventTarget | null) {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

const modalOpen = () => document.body.style.overflow === "hidden";

/** Position of `el` inside the page root, unaffected by the 3D transform. */
function offsetIn(el: HTMLElement, root: HTMLElement) {
  let x = 0;
  let y = 0;
  let n: HTMLElement | null = el;
  while (n && n !== root) {
    x += n.offsetLeft;
    y += n.offsetTop;
    n = n.offsetParent as HTMLElement | null;
  }
  return { x, y };
}

/* ------------------------- live work-experience layer ------------------------ */

type TimelineGeom = {
  page: number;
  top: number; // container top / height drive progress, like useScroll's target
  height: number;
  trackX: number;
  cards: { x: number; y: number; w: number; h: number; color: string }[];
  dots: { x: number; y: number }[];
};

function measureTimeline(roots: (HTMLDivElement | null)[]): TimelineGeom | null {
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    const tl = root?.querySelector<HTMLElement>("[data-tl]");
    const track = root?.querySelector<HTMLElement>("[data-tl-track]");
    if (!root || !tl || !track) continue;
    const t = offsetIn(tl, root);
    return {
      page: i,
      top: t.y,
      height: tl.offsetHeight,
      trackX: offsetIn(track, root).x, // translate(-50%) puts the 2px line's centre here
      cards: Array.from(root.querySelectorAll<HTMLElement>("[data-tl-card]")).map((c) => {
        const o = offsetIn(c, root);
        return { x: o.x, y: o.y, w: c.offsetWidth, h: c.offsetHeight, color: c.dataset.tlColor ?? "#a855f7" };
      }),
      dots: Array.from(root.querySelectorAll<HTMLElement>("[data-tl-dot]")).map((d) => offsetIn(d, root)),
    };
  }
  return null;
}

/**
 * The whole site as a sheet of paper made of particles (after "Gather" by
 * DAO). Each of the three pages is rendered by the real components, turned
 * into points, and floated in 3D. Scrolling reads down the sheet; keep
 * scrolling past the end and it swarms into the next page. The live DOM sits
 * invisibly on the exact same 3D transform, so links and buttons still work.
 */
export default function PageDeck({ pages, brand }: { pages: DeckPage[]; brand: DeckBrand }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageEls = useRef<(HTMLDivElement | null)[]>([]);
  const thumbRef = useRef<HTMLDivElement>(null);
  const hoverLayerRef = useRef<HTMLDivElement>(null);
  const hoverBoxRef = useRef<HTMLDivElement>(null);
  const hoverCardRef = useRef<HTMLElement | null>(null);
  const ghostRef = useRef<{ el: HTMLElement; root: HTMLElement; path: HTMLElement[] } | null>(null);
  const modeRef = useRef<"loading" | "particles" | "css" | "flat">("loading");
  const pullDownRef = useRef<HTMLDivElement>(null);
  const pullUpRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const glowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const engineRef = useRef<PaperEngine | null>(null);
  const pageRef = useRef(0);
  const tlRef = useRef<TimelineGeom | null>(null);
  const readyOnceRef = useRef(false);
  const activeRef = useRef(-1);

  const [page, setPage] = useState(0);
  const [paperW, setPaperW] = useState(1200);
  const [settings, setSettings] = useState<PaperSettings>(DEFAULT_SETTINGS);
  const [mode, setMode] = useState<"loading" | "particles" | "css" | "flat">("loading");
  modeRef.current = mode;
  const [status, setStatus] = useState("folding the page into particles");
  const [counts, setCounts] = useState<number[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [rasterKey, setRasterKey] = useState(0);
  const [tl, setTl] = useState<TimelineGeom | null>(null);
  // hidden → intro (big, centred, glowing) → show (small, bottom-left) → done
  const [hint, setHint] = useState<"hidden" | "intro" | "show" | "done">("hidden");
  const [touch, setTouch] = useState(false);

  // First visit: once the page has formed, show the "drag to tilt" hint and
  // tilt the sheet a little by itself so it's obvious it's 3D. The hint goes
  // after the first drag (remembered), or quietly after a while otherwise.
  useEffect(() => {
    if (mode !== "particles" || hint !== "hidden") return;
    setTouch(window.matchMedia("(pointer: coarse)").matches);
    let seen = false;
    try {
      seen = localStorage.getItem(HINT_KEY) === "1";
    } catch {}
    if (seen) return setHint("done");
    setHint("intro");
  }, [mode, hint]);

  useEffect(() => {
    if (hint === "intro") {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const nudge = reduced ? undefined : setTimeout(() => engineRef.current?.nudge(), 1200);
      const settle = setTimeout(() => setHint((h) => (h === "intro" ? "show" : h)), 4500);
      return () => {
        clearTimeout(nudge);
        clearTimeout(settle);
      };
    }
    if (hint === "show") {
      const fade = setTimeout(() => setHint((h) => (h === "show" ? "done" : h)), 12000);
      return () => clearTimeout(fade);
    }
  }, [hint]);

  const dismissHint = useCallback(() => {
    setHint((h) => (h === "intro" || h === "show" ? "done" : h));
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {}
  }, []);

  useEffect(() => {
    if (engineRef.current) engineRef.current.settings = settings;
  }, [settings]);

  /**
   * Project card hover. The live card is invisible, so mirror its hover state
   * on the paper: the card's particles lift and brighten (engine) and a violet
   * glow, in the site's own shadow-glow style, glides onto it.
   */
  const setCardHover = useCallback((card: HTMLElement | null) => {
    if (card === hoverCardRef.current) return;
    const engine = engineRef.current;
    const box = hoverBoxRef.current;
    const root = card?.closest<HTMLElement>("[data-page]");
    if (!card || !root || Number(root.dataset.page) !== pageRef.current) {
      hoverCardRef.current = null;
      engine?.setHighlight(pageRef.current, null);
      if (box) box.style.opacity = "0";
      return;
    }
    hoverCardRef.current = card;
    const o = offsetIn(card, root);
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    engine?.setHighlight(pageRef.current, { x0: o.x, y0: o.y, x1: o.x + w, y1: o.y + h });
    if (box) {
      // Coming from nothing: appear in place rather than sliding in from the last card.
      if (box.style.opacity !== "1") {
        box.style.transition = "none";
        void box.offsetWidth;
      }
      Object.assign(box.style, { left: `${o.x}px`, top: `${o.y - 6}px`, width: `${w}px`, height: `${h}px` });
      void box.offsetWidth;
      box.style.transition = "";
      box.style.opacity = "1";
    }
  }, []);

  /**
   * Link/button hover. Show the real element, with its real :hover CSS, in
   * place over the paper (it sits on the same 3D transform, pixel-aligned),
   * and have the engine hide its particles underneath. CSS in globals.css
   * (.paper-ghosting) keeps the rest of the page invisible and strips the
   * element's ancestors of their own paint so nothing else doubles up.
   */
  const setGhost = useCallback((el: HTMLElement | null, root: HTMLElement | null) => {
    if (ghostRef.current?.el === el) return;
    const prev = ghostRef.current;
    if (prev) {
      prev.el.removeAttribute("data-paper-live");
      prev.path.forEach((n) => n.removeAttribute("data-paper-path"));
      prev.root.classList.remove("paper-ghosting");
      ghostRef.current = null;
      engineRef.current?.setMask(0, null);
    }
    if (!el || !root || modeRef.current !== "particles") return;
    const path: HTMLElement[] = [];
    for (let n = el.parentElement; n && n !== root; n = n.parentElement) path.push(n);
    el.setAttribute("data-paper-live", "");
    path.forEach((n) => n.setAttribute("data-paper-path", ""));
    root.classList.add("paper-ghosting");
    ghostRef.current = { el, root, path };
    const o = offsetIn(el, root);
    engineRef.current?.setMask(Number(root.dataset.page), {
      x0: o.x - 2,
      y0: o.y - 2,
      x1: o.x + el.offsetWidth + 2,
      y1: o.y + el.offsetHeight + 2,
    });
  }, []);

  /** Route the element under the pointer to the right hover treatment. */
  const setHover = useCallback(
    (target: Element | null) => {
      const root = target?.closest<HTMLElement>("[data-page]") ?? null;
      const onPage = root && Number(root.dataset.page) === pageRef.current ? root : null;
      const card = onPage ? target!.closest<HTMLElement>("[data-project-card]") : null;
      const control = onPage && !card ? target!.closest<HTMLElement>("a[href], button") : null;
      setCardHover(card);
      setGhost(control, onPage);
    },
    [setCardHover, setGhost]
  );

  /* ---------------- per-frame view sync ---------------- */
  const onView = useCallback((v: ViewState) => {
    const cur = pageRef.current;
    const el = pageEls.current[cur];
    if (el) el.style.transform = v.css;
    const hoverLayer = hoverLayerRef.current;
    if (hoverLayer) {
      hoverLayer.style.transform = v.css;
      hoverLayer.style.opacity = v.transitioning ? "0" : "1";
    }

    // Reading position.
    const thumb = thumbRef.current;
    if (thumb) {
      const range = v.maxScroll + v.viewH;
      const h = Math.max(0.08, Math.min(1, v.viewH / Math.max(range, 1)));
      const p = v.maxScroll > 0 ? Math.max(0, Math.min(1, v.scroll / v.maxScroll)) : 0;
      thumb.style.height = `${h * 100}%`;
      thumb.style.top = `${p * (1 - h) * 100}%`;
    }

    // "Keep scrolling" cues while pulling past either end.
    const k = Math.min(1, Math.abs(v.pull) / PULL_TURN);
    for (const [ref, on] of [
      [pullDownRef, v.pull > 0],
      [pullUpRef, v.pull < 0],
    ] as const) {
      const node = ref.current;
      if (!node) continue;
      node.style.opacity = on ? String(Math.min(1, Math.abs(v.pull) / 50)) : "0";
      const bar = node.querySelector<HTMLElement>("[data-bar]");
      if (bar) bar.style.transform = `scaleX(${on ? k : 0})`;
    }

    // Work experience: progress line + active glow, driven by the paper's
    // scroll exactly like Timeline's useScroll(["start 0.2", "end 0.8"]).
    const g = tlRef.current;
    const live = liveRef.current;
    if (!g || !live) return;
    const show = cur === g.page && !v.transitioning && Boolean(engineRef.current?.hasPage(cur));
    live.style.opacity = show ? "1" : "0";
    if (cur !== g.page) return;
    live.style.transform = v.css;
    const start = g.top - 0.2 * v.viewH;
    const end = g.top + g.height - 0.8 * v.viewH;
    const progress = Math.max(0, Math.min(1, (v.scroll - start) / Math.max(1, end - start)));
    const fill = fillRef.current;
    if (fill) fill.style.height = `${progress * g.height}px`;
    const last = g.cards.length - 1;
    const active = last < 0 ? -1 : Math.min(last, Math.max(0, Math.round(progress * last)));
    if (active !== activeRef.current) {
      activeRef.current = active;
      glowRefs.current.forEach((node, i) => {
        if (node) node.style.opacity = i === active ? "1" : "0";
      });
      const color = g.cards[active]?.color ?? "#a855f7";
      if (fill) {
        fill.style.backgroundColor = color;
        fill.style.boxShadow = `0 0 20px ${withAlpha(color, 0.55)}`;
      }
    }
  }, []);

  /* ---------------- engine ---------------- */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let engine: PaperEngine;
    try {
      engine = new PaperEngine(canvas);
    } catch {
      setMode("flat"); // no WebGL: plain scrolling site
      return;
    }
    engineRef.current = engine;
    engine.paperWidth = paperWidthFor(window.innerWidth);
    setPaperW(engine.paperWidth);
    engine.onView = onView;
    engine.start();

    let t: ReturnType<typeof setTimeout>;
    const onResize = () => {
      engine.resize();
      clearTimeout(t);
      t = setTimeout(() => {
        engine.paperWidth = paperWidthFor(window.innerWidth);
        setPaperW(engine.paperWidth);
        setRasterKey((k) => k + 1);
      }, 450);
    };
    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", onResize);
      engine.dispose();
      engineRef.current = null;
    };
  }, [onView]);

  /* ---------------- page → particles ---------------- */
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    let cancelled = false;
    const startedAt = performance.now();
    (async () => {
      await (document.fonts?.ready ?? Promise.resolve());
      // The pages only get the window's width a render after mount; measuring,
      // keying or photographing before that would use the initial layout.
      for (let t = 0; t < 60 && pageEls.current.some((el) => el && el.offsetWidth !== engine.paperWidth); t++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      if (cancelled) return;
      pageEls.current.forEach((el, i) => {
        if (el) engine.heights[i] = el.offsetHeight;
      });

      // Work-experience geometry: live layer + particle reveals for cards/dots.
      const g = measureTimeline(pageEls.current);
      tlRef.current = g;
      activeRef.current = -1;
      setTl(g);
      if (g) {
        const prev = engine.reveals.get(g.page) ?? [];
        const regions: Reveal[] = [
          ...g.dots.map((d) => ({ x0: d.x - 14, y0: d.y - 14, x1: d.x + 14, y1: d.y + 14, kind: 1 as const, amount: 0.6 })),
          ...g.cards.map((c) => ({ x0: c.x - 2, y0: c.y - 2, x1: c.x + c.w + 2, y1: c.y + c.h + 2, kind: 0 as const, amount: 0.3 })),
        ].map((r, i) => ({ ...r, start: prev[i]?.start ?? Infinity }));
        engine.reveals.set(g.page, regions);
      }

      const n = pages.length;
      const done = new Set<number>();
      const keys: (string | null)[] = new Array(n).fill(null);
      // Off-screen pages wait until this time, so the first page's swarm-in
      // and the instructions intro play without hitches.
      let settleUntil = 0;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      const finish = (i: number, pts: PaperPoints) => {
        engine.setPage(i, pts);
        done.add(i);
        setCounts((c) => {
          const next = [...c];
          next[i] = pts.count;
          return next;
        });
        if (i === pageRef.current) {
          setMode("particles");
          if (!readyOnceRef.current) {
            readyOnceRef.current = true;
            setStatus(INSTRUCTIONS);
            settleUntil = performance.now() + 2600;
          }
        }
      };

      const keyFor = (i: number) => {
        const el = pageEls.current[i];
        return el ? (keys[i] = pageSignature(el)) : null;
      };

      // The About portrait plays a short ASCII scramble right after load that
      // always ends on its fixed art (it also starts on it). Don't photograph
      // it mid-scramble: give the scramble time to start (1.2s from load),
      // then wait (up to 3s) until the final art shows. Returns false if it
      // never did, in which case the photo is used but not cached.
      const scrambleDone = async (el: HTMLElement) => {
        const pre = el.querySelector("pre");
        if (!pre) return true;
        const early = startedAt + 1200 - performance.now();
        if (early > 0) await sleep(early);
        for (let k = 0; k < 30 && !cancelled; k++) {
          if (pre.textContent === ABOUT_ME_ASCII) return true;
          await sleep(100);
        }
        return pre.textContent === ABOUT_ME_ASCII;
      };

      // The unfinished page nearest the one being looked at (itself first).
      const nextNeeded = () => {
        const c = pageRef.current;
        if (!done.has(c)) return c;
        for (let d = 1; d < n; d++)
          for (const j of [c + d, c - d]) if (j >= 0 && j < n && !done.has(j)) return j;
        return -1;
      };

      // Pages in order of need: the one on screen first, then nearest first.
      // Each one is first looked up in the cache (converted on an earlier
      // visit: no photographing, no waiting). A miss is photographed: the
      // page on screen straight away; off-screen ones only after the opening
      // animations, one per idle moment. A page turned to meanwhile jumps the queue.
      const triedCache = new Set<number>();
      while (!cancelled) {
        let i = nextNeeded();
        if (i < 0) break;
        if (!triedCache.has(i)) {
          triedCache.add(i);
          const key = keyFor(i);
          const hit = key ? await cacheGet(key) : null;
          if (cancelled) return;
          if (hit) {
            finish(i, hit);
            continue;
          }
        }
        if (i !== pageRef.current) {
          while (!cancelled && performance.now() < settleUntil && done.has(pageRef.current)) await sleep(100);
          await new Promise<void>((r) =>
            "requestIdleCallback" in window ? window.requestIdleCallback(() => r(), { timeout: 400 }) : setTimeout(r, 50)
          );
          if (cancelled) return;
          if (nextNeeded() !== i) continue; // they turned to another unfinished page
        }
        const el = pageEls.current[i];
        if (!el) return;
        // Only narrate the first build; re-folds after a resize keep the
        // instructions up (and don't replay their intro).
        if (!readyOnceRef.current) setStatus(`folding page ${pad(i)} into particles`);
        try {
          let clean = await scrambleDone(el);
          if (cancelled) return;
          const pts = await rasterizePage(el);
          if (cancelled) return;
          const pre = el.querySelector("pre");
          if (pre && pre.textContent !== ABOUT_ME_ASCII) clean = false; // changed during the photo
          finish(i, pts);
          const key = keys[i];
          if (key && clean) void cachePut(key, pts);
        } catch (err) {
          console.error("[paper] could not turn the page into particles:", err);
          if (!cancelled) {
            engine.hideLoader = true;
            if (g) engine.reveals.delete(g.page);
            setMode("css"); // still a 3D sheet, just drawn by the browser
            setStatus("particles unavailable · showing the page itself");
          }
          return;
        }
      }
      if (!cancelled) {
        // Keep just these pages in the cache; older versions are dropped.
        void cacheKeepOnly(keys.filter((k): k is string => Boolean(k)));
        if (!readyOnceRef.current) {
          readyOnceRef.current = true;
          setStatus(INSTRUCTIONS);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rasterKey, pages]);

  /* ---------------- navigation ---------------- */
  const goTo = useCallback(
    (next: number, anchor?: string) => {
      const engine = engineRef.current;
      next = Math.max(0, Math.min(pages.length - 1, next));
      const root = pageEls.current[next];
      const target = anchor && anchor !== END ? document.getElementById(anchor) : null;
      const y = target && root ? offsetIn(target, root).y : null;
      if (!engine) {
        // Flat fallback: behave like a normal page.
        pageRef.current = next;
        setPage(next);
        requestAnimationFrame(() => (target ?? root)?.scrollIntoView({ behavior: "smooth" }));
        return;
      }
      if (next !== pageRef.current) {
        setHover(null);
        // The engine needs the landing spot up front: it pairs the particles
        // on screen now with the ones that will be on screen there.
        engine.show(next, anchor === END ? "end" : y ?? 0);
        pageRef.current = next;
        setPage(next);
      } else {
        engine.scrollToPageY(anchor === END ? 1e9 : y ?? 0);
      }
    },
    [pages.length, setHover]
  );

  /** Scroll the sheet; pulling past an end turns to the neighbouring page. */
  const scrollPaper = useCallback(
    (dy: number) => {
      const engine = engineRef.current;
      if (!engine) return;
      const pull = engine.scrollBy(dy);
      const cur = pageRef.current;
      if (pull > PULL_TURN && cur < pages.length - 1) goTo(cur + 1);
      else if (pull < -PULL_TURN && cur > 0) goTo(cur - 1, END);
    },
    [goTo, pages.length]
  );

  // "#section" links → owning page + scroll position on the sheet.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (!a) return;
      const id = a.getAttribute("href")!.slice(1);
      e.preventDefault();
      if (id === "top" || id === "") return goTo(0);
      const owner = document.getElementById(id)?.closest<HTMLElement>("[data-page]");
      if (owner) goTo(Number(owner.dataset.page), id);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [goTo]);

  // Deep link on load.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id) return;
    const owner = document.getElementById(id)?.closest<HTMLElement>("[data-page]");
    if (!owner) return;
    const idx = Number(owner.dataset.page);
    pageRef.current = idx;
    setPage(idx);
    const engine = engineRef.current;
    if (engine) {
      engine.current = idx;
      const y = offsetIn(document.getElementById(id)!, owner).y;
      requestAnimationFrame(() => engine.scrollToPageY(y, true));
    }
  }, []);

  /* ---------------- input: wheel, drag, keys ---------------- */
  useEffect(() => {
    let down: { id: number; x: number; y: number; lx: number; ly: number; touch: boolean } | null = null;
    let moved = false;
    let swallowClick = false;
    const inChrome = (t: EventTarget | null) => t instanceof Element && Boolean(t.closest("[data-chrome]"));

    const onDown = (e: PointerEvent) => {
      if (modalOpen() || inChrome(e.target) || e.button !== 0) return;
      down = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, touch: e.pointerType !== "mouse" };
      moved = false;
    };
    const onMove = (e: PointerEvent) => {
      const engine = engineRef.current;
      if (!engine) return;
      const overPaper = e.pointerType === "mouse" && !inChrome(e.target) && !modalOpen();
      engine.pointer(e.clientX, e.clientY, overPaper);
      setHover(overPaper ? (e.target as Element | null) : null);
      if (!down || e.pointerId !== down.id) return;
      const dx = e.clientX - down.lx;
      const dy = e.clientY - down.ly;
      down.lx = e.clientX;
      down.ly = e.clientY;
      if (!moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) {
        moved = true;
        engine.setDragging(true);
        dismissHint();
        stageRef.current?.classList.add("cursor-grabbing");
      }
      if (!moved) return;
      if (down.touch) {
        scrollPaper(-dy);
        engine.rotateBy(dx, 0);
      } else {
        engine.rotateBy(dx, dy);
      }
    };
    const onUp = (e: PointerEvent) => {
      const engine = engineRef.current;
      if (!down || e.pointerId !== down.id) return;
      if (moved) {
        swallowClick = true;
        setTimeout(() => (swallowClick = false), 0);
      } else if (engine) {
        const interactive = (e.target as Element | null)?.closest?.("a,button,input,label,select,textarea");
        if (!interactive) engine.splash(e.clientX, e.clientY);
      }
      engine?.setDragging(false);
      stageRef.current?.classList.remove("cursor-grabbing");
      down = null;
    };
    const onClickCapture = (e: MouseEvent) => {
      if (swallowClick) {
        e.preventDefault();
        e.stopPropagation();
        swallowClick = false;
      }
    };
    const onWheel = (e: WheelEvent) => {
      const engine = engineRef.current;
      if (!engine || modalOpen()) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
      if (e.ctrlKey) engine.zoomBy(Math.exp(-e.deltaY * unit * 0.01));
      else scrollPaper(e.deltaY * unit);
    };
    const onKey = (e: KeyboardEvent) => {
      const engine = engineRef.current;
      if (!engine || isTyping(e.target) || e.altKey || e.metaKey || e.ctrlKey || modalOpen()) return;
      const page = window.innerHeight * 0.85;
      const act: Record<string, () => void> = {
        " ": () => scrollPaper(e.shiftKey ? -page : page),
        PageDown: () => scrollPaper(page),
        PageUp: () => scrollPaper(-page),
        ArrowDown: () => scrollPaper(90),
        ArrowUp: () => scrollPaper(-90),
        Home: () => engine.scrollToPageY(0),
        End: () => engine.scrollToPageY(1e9),
        r: () => engine.reset(),
        R: () => engine.reset(),
        "+": () => engine.zoomBy(1.15),
        "=": () => engine.zoomBy(1.15),
        "-": () => engine.zoomBy(1 / 1.15),
      };
      const fn = act[e.key];
      if (!fn) return;
      if (e.key === " " && (e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement)) return;
      e.preventDefault();
      fn();
    };
    const onLeave = () => {
      engineRef.current?.pointer(0, 0, false);
      setHover(null);
    };
    const onFs = () => setFullscreen(Boolean(document.fullscreenElement));

    window.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("click", onClickCapture, true);
    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerleave", onLeave);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }, [scrollPaper, dismissHint, setHover]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  };

  const flat = mode === "flat";
  const pageOpacity = mode === "css" ? 1 : 0;
  const isLast = page === pages.length - 1;

  return (
    <>
      <canvas ref={canvasRef} aria-hidden className="pointer-events-none fixed inset-0 z-0 h-full w-full" />

      {/* The live page: same 3D transform as the particles, invisible but clickable. */}
      <div
        ref={stageRef}
        className={flat ? "relative" : "fixed inset-0 z-10 cursor-grab touch-none select-none overflow-hidden"}
        style={flat ? undefined : { perspective: `${PERSPECTIVE}px` }}
      >
        {pages.map((p, i) => (
          <div
            key={p.key}
            ref={(el) => {
              pageEls.current[i] = el;
            }}
            data-page={i}
            className={flat ? "" : "absolute left-0 top-0 origin-top-left"}
            style={
              flat
                ? { display: i === page ? undefined : "none" }
                : {
                    width: paperW,
                    opacity: pageOpacity,
                    visibility: i === page ? "visible" : "hidden",
                    pointerEvents: i === page ? "auto" : "none",
                    // No opacity transition: this layer must switch instantly,
                    // or un-hovering a link fades the whole real page over the
                    // particles for a moment (a visible "flash").
                  }
            }
          >
            {p.content}
            <div className="flex justify-center pb-24 pt-6">
              <button
                type="button"
                onClick={() => goTo(i === pages.length - 1 ? 0 : i + 1)}
                className={`${tracked} text-[11px] text-term-muted transition-colors hover:text-accent-bright`}
              >
                {i === pages.length - 1
                  ? `↺ back to ${pad(0)} · ${pages[0].label}`
                  : `↓ keep scrolling · ${pad(i + 1)} ${pages[i + 1].label}`}
              </button>
            </div>
          </div>
        ))}

        {/* Project hover glow, riding the same 3D transform as the paper. */}
        {!flat && (
          <div
            ref={hoverLayerRef}
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 origin-top-left transition-opacity duration-300"
            style={{ width: paperW }}
          >
            <div
              ref={hoverBoxRef}
              className="absolute rounded-2xl border transition-[left,top,width,height,opacity] duration-300 ease-out"
              style={{
                opacity: 0,
                borderColor: "rgba(168,85,247,0.55)",
                boxShadow:
                  "0 0 0 1px rgba(168,85,247,0.3), 0 0 24px rgba(168,85,247,0.35), 0 0 56px rgba(168,85,247,0.15)",
              }}
            />
          </div>
        )}

        {/* Live work-experience animation, riding the same 3D transform. */}
        {!flat && tl && (
          <div
            ref={liveRef}
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 origin-top-left transition-opacity duration-300"
            style={{ width: paperW, opacity: 0 }}
          >
            <div
              ref={fillRef}
              className="absolute w-0.5 transition-[background-color,box-shadow] duration-500 ease-out"
              style={{ left: tl.trackX - 1, top: tl.top, height: 0 }}
            />
            {tl.cards.map((c, i) => (
              <div
                key={i}
                ref={(el) => {
                  glowRefs.current[i] = el;
                }}
                className="absolute rounded-xl border transition-opacity duration-500"
                style={{
                  left: c.x,
                  top: c.y,
                  width: c.w,
                  height: c.h,
                  opacity: 0,
                  borderColor: withAlpha(c.color, 0.9),
                  boxShadow: `0 0 0 1px ${withAlpha(c.color, 0.5)}, 0 0 40px ${withAlpha(c.color, 0.45)}`,
                }}
              />
            ))}
          </div>
        )}
      </div>

      {!flat && (
        <>
          {/* ---------- top-left brand ---------- */}
          <div data-chrome className="pointer-events-none fixed left-6 top-6 z-30 grid gap-2.5 [text-shadow:0_0_6px_#0d0d0e]">
            <a href="#top" className="pointer-events-auto flex items-center gap-2 font-mono text-sm">
              <span className="text-term-green">➜</span>
              <span className="text-term-muted">~/</span>
              <span className="text-accent-bright">{brand.name.toLowerCase().replace(/\s+/g, "-")}</span>
            </a>
            <div className={`${tracked} hidden text-[9px] leading-[1.9] text-term-muted sm:block`}>
              <p>{brand.role}</p>
              <p>
                page {pad(page)} / {pad(pages.length - 1)} · {pages[page].label}
                {counts[page] ? ` · ${counts[page].toLocaleString()} points` : ""}
              </p>
              {/* The instructions get a violet pulse running through the lettering. */}
              {status === INSTRUCTIONS ? <PaperInstructions text={status} /> : <p>{status}</p>}
            </div>
          </div>

          {/* ---------- top-right icons ---------- */}
          <div data-chrome className="fixed right-6 top-6 z-30 flex flex-col items-end gap-4 text-term-muted">
            {brand.github && (
              <a href={brand.github} target="_blank" rel="noreferrer" aria-label="GitHub" className="hover:text-white">
                <Github size={18} strokeWidth={1.4} />
              </a>
            )}
            {brand.linkedin && (
              <a href={brand.linkedin} target="_blank" rel="noreferrer" aria-label="LinkedIn" className="hover:text-white">
                <Linkedin size={18} strokeWidth={1.4} />
              </a>
            )}
            <a href={`mailto:${brand.email}`} aria-label="Email" className="hover:text-white">
              <Mail size={18} strokeWidth={1.4} />
            </a>
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              className="hidden hover:text-white lg:block"
            >
              {fullscreen ? <Minimize2 size={17} strokeWidth={1.4} /> : <Maximize2 size={17} strokeWidth={1.4} />}
            </button>
          </div>

          {/* ---------- right: reading position ---------- */}
          <div data-chrome className="pointer-events-none fixed right-7 top-1/2 z-30 h-40 w-px -translate-y-1/2 bg-white/10">
            <div ref={thumbRef} className="absolute left-0 w-px bg-white/70" />
          </div>

          {/* ---------- "keep scrolling" cues at the ends of a page ---------- */}
          <div
            ref={pullDownRef}
            data-chrome
            className={`${tracked} pointer-events-none fixed bottom-8 left-1/2 z-30 grid -translate-x-1/2 justify-items-center gap-2 text-[9.5px] text-white/70 [text-shadow:0_0_6px_#0d0d0e]`}
            style={{ opacity: 0 }}
          >
            {!isLast && <span>keep scrolling · {pad(page + 1)} {pages[page + 1].label}</span>}
            <span className="h-px w-32 bg-white/15">
              <span data-bar className="block h-px w-full origin-left bg-white/80" style={{ transform: "scaleX(0)" }} />
            </span>
          </div>
          <div
            ref={pullUpRef}
            data-chrome
            className={`${tracked} pointer-events-none fixed left-1/2 top-8 z-30 grid -translate-x-1/2 justify-items-center gap-2 text-[9.5px] text-white/70 [text-shadow:0_0_6px_#0d0d0e]`}
            style={{ opacity: 0 }}
          >
            <span className="h-px w-32 bg-white/15">
              <span data-bar className="block h-px w-full origin-left bg-white/80" style={{ transform: "scaleX(0)" }} />
            </span>
            {page > 0 && <span>keep scrolling · {pad(page - 1)} {pages[page - 1].label}</span>}
          </div>

          {/* ---------- "drag to tilt" hint ----------
              Arrives big and glowing at the bottom centre, then settles into
              the bottom-left corner until the first drag. */}
          <div
            data-chrome
            role="status"
            className={`${tracked} pointer-events-none fixed z-30 flex items-center gap-3 transition-all duration-700 ease-out ${
              hint === "hidden" || hint === "intro"
                ? "bottom-20 left-1/2 -translate-x-1/2 rounded-full border border-accent/50 bg-black/60 px-6 py-3 text-[12px] text-white backdrop-blur paper-hint-pulse"
                : "bottom-6 left-6 translate-x-0 rounded-full border border-transparent bg-transparent px-0 py-0 text-[10px] text-white/75 [text-shadow:0_0_6px_#0d0d0e]"
            } ${hint === "intro" || hint === "show" ? "scale-100 opacity-100" : "scale-95 opacity-0"}`}
          >
            <Hand
              strokeWidth={1.5}
              aria-hidden
              className={`paper-hint-hand shrink-0 text-accent-bright transition-all duration-700 ${
                hint === "intro" ? "h-[18px] w-[18px]" : "h-4 w-4"
              }`}
            />
            <span className={hint === "intro" ? "paper-hint-shimmer" : ""}>
              {touch ? "drag to tilt · tap to ripple" : "click & drag to tilt · click to ripple"}
            </span>
          </div>

          {/* ---------- light (bottom-right) ---------- */}
          <div
            data-chrome
            className={`${tracked} fixed bottom-6 right-6 z-30 hidden items-center gap-3 text-[9.5px] text-term-muted lg:flex`}
          >
            <span>light</span>
            {LIGHTS.map((l, i) => (
              <button
                key={l.name}
                type="button"
                title={l.name}
                aria-label={`${l.name} light`}
                onClick={() => setSettings((s) => ({ ...s, light: i }))}
                className={`h-3.5 w-3.5 rounded-full transition-transform ${
                  settings.light === i ? "scale-110 ring-1 ring-white ring-offset-2 ring-offset-bg" : "opacity-70 hover:opacity-100"
                }`}
                style={{ background: l.hex }}
              />
            ))}
          </div>
        </>
      )}
    </>
  );
}
