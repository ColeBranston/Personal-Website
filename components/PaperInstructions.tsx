"use client";

import { useEffect, useState } from "react";

// Same "static" idea as the About section's ASCII scramble: characters
// resolve out of noise, here left to right like a terminal printing.
const GLYPHS = "#%&*+=<>/\\|~^$@";
const DECODE_MS = 950;
const INTRO_MS = 1900;

/**
 * The top-left how-to line. On every load it decodes in from scrambled
 * glyphs, wide-spaced and blurred, then snaps into place with a violet glow,
 * a small pop and an underline sweep; after that it keeps the slow violet
 * pulse that runs through the lettering (.paper-instructions).
 */
export default function PaperInstructions({ text }: { text: string }) {
  const [shown, setShown] = useState(text);
  const [phase, setPhase] = useState<"intro" | "pulse">("intro");

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(text);
      setPhase("pulse");
      return;
    }
    const chars = [...text];
    // Left-to-right with a little jitter; spaces and separators are fixed.
    const lockAt = chars.map((ch, i) =>
      ch === " " || ch === "·" ? 0 : (i / chars.length) * DECODE_MS * 0.7 + Math.random() * DECODE_MS * 0.3
    );
    const start = performance.now();
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      const t = now - start;
      if (t >= DECODE_MS) {
        setShown(text);
        return;
      }
      if (now - last > 40) {
        last = now;
        setShown(chars.map((ch, i) => (t >= lockAt[i] ? ch : GLYPHS[(Math.random() * GLYPHS.length) | 0])).join(""));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const done = setTimeout(() => setPhase("pulse"), INTRO_MS);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(done);
    };
  }, [text]);

  return (
    <p className={phase === "intro" ? "paper-instructions-intro" : "paper-instructions"} aria-label={text}>
      <span aria-hidden>{shown}</span>
    </p>
  );
}
