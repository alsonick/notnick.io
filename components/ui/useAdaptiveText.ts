import { RefObject, useEffect } from "react";
import type { PixelsRequest, PixelsResponse } from "./imagePixels.worker";

// Next.js
import { useRouter } from "next/router";

type RGB = [number, number, number];

/**
 * Keeps the text on a floating `.liquid-glass` bar (the nav, the mini player)
 * legible over whatever has scrolled under it.
 *
 * The page behind every element inside `ref` marked `data-adaptive-text` is
 * sampled: images (read through a small canvas) and solid backgrounds, tinted
 * the way the glass tints them. Then one choice is made for the whole bar, so
 * its parts never disagree: keep the theme's own text colours, or swap to the
 * opposite ones (`data-adaptive="swapped"` on the bar, which globals.css
 * styles). Whichever leaves the worst-placed text more contrast wins, so over
 * the page itself nothing changes.
 *
 * `data-adaptive-text` is plain text; `data-adaptive-text="muted"` is the
 * fainter secondary kind, which has colours of its own.
 */

// `.liquid-glass` lays a translucent white over the page: 0.06 of it in dark
// mode, 0.45 in light mode. Keep in sync with globals.css.
const GLASS_WHITE = { dark: 0.06, light: 0.45 };

// The text colours in play: each theme's own (as the components set them) and
// the one it swaps to (globals.css). Keep in sync with both.
type Pair = { own: RGB; swapped: RGB };
const TEXT: Record<"plain" | "muted", Record<"dark" | "light", Pair>> = {
  plain: {
    dark: { own: [209, 213, 219], swapped: [17, 24, 39] }, // gray-300 / gray-900
    light: { own: [75, 85, 99], swapped: [243, 244, 246] }, // gray-600 / gray-100
  },
  muted: {
    dark: { own: [156, 163, 175], swapped: [75, 85, 99] }, // gray-400 / gray-600
    light: { own: [107, 114, 128], swapped: [209, 213, 219] }, // gray-500 / gray-300
  },
};

// Once chosen, a colour is kept until the other one reads this much better,
// so a backdrop near the line doesn't make it flicker.
const STICKINESS = 1.25;

// While the colours swap, the bar is marked `data-adaptive-fading` for this
// long, which globals.css uses to cross-fade them more slowly than a hover
// does. Keep in sync with the duration there.
const FADE_MS = 600;

// How long the page takes to fade between themes (Toggle.tsx and the body's
// transition, 150ms each), with some room to spare.
const THEME_SETTLE_MS = 300;

// The glass blurs the page by 20px, so what shows behind some text reaches a
// little past it. Sampled over a grid that far out, a column per this many
// pixels across (an icon gets a couple, a title several).
const BLUR_REACH = 12;
const COLUMN_EVERY = 24;
const MAX_COLUMNS = 6;
const ROWS = 3;

// Looked at again at most this often while the page scrolls (and once more
// when it stops). Each look reads the page at dozens of points, which is too
// much to do every frame, and the colours take far longer than this to fade.
const INTERVAL_MS = 120;

// Images are read from a copy no bigger than this on either side; the glass
// blurs everything under it anyway.
const SAMPLE_SIZE = 96;

type RGBA = [number, number, number, number];

/**
 * What one look at the page has read so far. The same elements turn up under
 * most of the points sampled, and they can't change mid-look, so each is read
 * once per look.
 */
interface Look {
  backgrounds: Map<Element, RGBA | null>;
  images: Map<HTMLImageElement, { rect: DOMRect; fit: string; opacity: number }>;
}

const backgroundOf = (el: Element, look: Look) => {
  let parsed = look.backgrounds.get(el);
  if (parsed === undefined) {
    parsed = parseColor(getComputedStyle(el).backgroundColor);
    look.backgrounds.set(el, parsed);
  }
  return parsed;
};

interface Sampled {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

// Pixel data per image URL: null while loading, or when it can't be read
// (another origin without CORS), which counts as "can't tell".
const imageCache = new Map<string, Sampled | null>();

const luminance = ([r, g, b]: RGB) => {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

const contrast = (a: number, b: number) =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

const parseColor = (value: string): RGBA | null => {
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (!match) return null;
  const parts = match[1]
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(parseFloat);
  if (parts.length < 3) return null;
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
};

// One worker reads every picture (see imagePixels.worker.ts), started the
// first time one is needed. Null once it's known not to work here.
let pixelsWorker: Worker | null | undefined;
let nextRequest = 0;
const requests = new Map<number, (response: PixelsResponse) => void>();

const readInWorker = (src: string, width: number, height: number) =>
  new Promise<"unsupported" | "unreadable" | Sampled>((resolve) => {
    if (pixelsWorker === undefined) {
      try {
        pixelsWorker = new Worker(
          new URL("./imagePixels.worker.ts", import.meta.url),
        );
        pixelsWorker.onmessage = ({ data }: MessageEvent<PixelsResponse>) => {
          requests.get(data.id)?.(data);
          requests.delete(data.id);
        };
        // Its script failed to load: answer what's waiting, and stop using it.
        pixelsWorker.onerror = () => {
          pixelsWorker?.terminate();
          pixelsWorker = null;
          requests.forEach((answer, id) => answer({ id, status: "unsupported" }));
          requests.clear();
        };
      } catch {
        pixelsWorker = null;
      }
    }
    if (!pixelsWorker) {
      resolve("unsupported");
      return;
    }

    const id = nextRequest++;
    requests.set(id, (response) =>
      resolve(
        response.status === "ok"
          ? { data: response.data, width, height }
          : response.status,
      ),
    );
    const request: PixelsRequest = {
      id,
      // The worker resolves addresses against its own script's.
      src: new URL(src, document.baseURI).href,
      width,
      height,
    };
    pixelsWorker.postMessage(request);
  });

/** The old way, on the main thread: a canvas decodes and scales the picture. */
const readHere = (src: string, width: number, height: number) =>
  new Promise<Sampled | null>((resolve) => {
    const copy = new Image();
    copy.crossOrigin = "anonymous";
    copy.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(copy, 0, 0, width, height);
        resolve({
          data: ctx.getImageData(0, 0, width, height).data,
          width,
          height,
        });
      } catch {
        // Tainted canvas: unreadable.
        resolve(null);
      }
    };
    copy.onerror = () => resolve(null);
    copy.src = src;
  });

/** Starts reading an image's pixels; `onReady` runs once they're in. */
const loadImage = (img: HTMLImageElement, src: string, onReady: () => void) => {
  if (imageCache.has(src)) return;
  imageCache.set(src, null);

  const scale = Math.min(
    1,
    SAMPLE_SIZE / Math.max(img.naturalWidth, img.naturalHeight),
  );
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));

  readInWorker(src, width, height)
    .then((result) =>
      result === "unsupported"
        ? readHere(src, width, height)
        : result === "unreadable"
          ? null
          : result,
    )
    .then((sampled) => {
      if (!sampled) return;
      imageCache.set(src, sampled);
      onReady();
    });
};

/**
 * The colour of an <img> at a point on screen, following its object-fit, or
 * null when the point falls outside the drawn picture or it isn't read yet.
 */
const sampleImage = (
  img: HTMLImageElement,
  x: number,
  y: number,
  look: Look,
  onReady: () => void,
): RGBA | null => {
  const src = img.currentSrc || img.src;
  if (!src || !img.naturalWidth) return null;

  const sampled = imageCache.get(src);
  if (!sampled) {
    loadImage(img, src, onReady);
    return null;
  }

  let box = look.images.get(img);
  if (!box) {
    const style = getComputedStyle(img);
    box = {
      rect: img.getBoundingClientRect(),
      fit: style.objectFit,
      opacity: Number(style.opacity),
    };
    look.images.set(img, box);
  }
  const { rect, fit, opacity } = box;
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;

  // Where the picture is drawn inside the element's box.
  let drawW = rect.width;
  let drawH = rect.height;
  if (fit === "cover" || fit === "contain" || fit === "scale-down") {
    const scale =
      fit === "cover"
        ? Math.max(rect.width / iw, rect.height / ih)
        : Math.min(
            rect.width / iw,
            rect.height / ih,
            fit === "scale-down" ? 1 : Infinity,
          );
    drawW = iw * scale;
    drawH = ih * scale;
  } else if (fit === "none") {
    drawW = iw;
    drawH = ih;
  }
  const left = rect.left + (rect.width - drawW) / 2;
  const top = rect.top + (rect.height - drawH) / 2;

  const u = (x - left) / drawW;
  const v = (y - top) / drawH;
  if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;

  const px = Math.floor(u * sampled.width);
  const py = Math.floor(v * sampled.height);
  const i = (py * sampled.width + px) * 4;
  const d = sampled.data;
  return [
    d[i],
    d[i + 1],
    d[i + 2],
    (d[i + 3] / 255) * opacity,
  ];
};

/**
 * The page's own background, which shows wherever nothing else is painted. The
 * browser takes it from <html>, or from <body> when <html> has none, and
 * paints it over the whole canvas, even past where <body>'s box ends (which,
 * scrolled far enough down, a point can be).
 */
const pageBackground = (look: Look): RGBA | null => {
  for (const el of [document.documentElement, document.body]) {
    const parsed = backgroundOf(el, look);
    if (parsed && parsed[3] > 0) return [parsed[0], parsed[1], parsed[2], 1];
  }
  return null;
};

/**
 * The colour showing at a point on screen beneath `skip`: images and solid
 * backgrounds, layered top to bottom until one is opaque, over `base`.
 */
const colorAt = (
  x: number,
  y: number,
  skip: Element,
  base: RGBA | null,
  look: Look,
  onReady: () => void,
): RGB | null => {
  let color: RGB = [0, 0, 0];
  let remaining = 1; // how much of what's below still shows through

  const add = ([r, g, b, a]: RGBA) => {
    const weight = remaining * a;
    color = [
      color[0] + r * weight,
      color[1] + g * weight,
      color[2] + b * weight,
    ];
    remaining -= weight;
  };

  for (const el of document.elementsFromPoint(x, y)) {
    if (skip.contains(el)) continue;
    // The rest is the canvas, counted as `base`.
    if (el === document.documentElement) break;

    if (el instanceof HTMLImageElement) {
      const sample = sampleImage(el, x, y, look, onReady);
      if (sample) add(sample);
    } else {
      const parsed = backgroundOf(el, look);
      if (parsed && parsed[3] > 0) add(parsed);
    }
    if (remaining < 0.02) break;
  }
  if (base && remaining > 0) add(base);

  // Nothing opaque underneath, not even the page: too unsure to judge.
  if (remaining > 0.5) return null;
  return [
    color[0] / (1 - remaining),
    color[1] / (1 - remaining),
    color[2] / (1 - remaining),
  ];
};

/**
 * `active` is for a bar that isn't always on the page: pass whether it's
 * rendered, so the watching starts once it is.
 */
export const useAdaptiveText = (ref: RefObject<HTMLElement>, active = true) => {
  const router = useRouter();

  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastLook = -Infinity;
    let fadeEnd: ReturnType<typeof setTimeout>;

    /** Swaps the colours (or swaps them back), fading between the two. */
    const setSwapped = (swapped: boolean) => {
      if (swapped === (root.dataset.adaptive === "swapped")) return;
      root.dataset.adaptiveFading = "";
      if (swapped) root.dataset.adaptive = "swapped";
      else delete root.dataset.adaptive;
      clearTimeout(fadeEnd);
      fadeEnd = setTimeout(() => {
        delete root.dataset.adaptiveFading;
      }, FADE_MS + 100);
    };

    // Theme the current choice was made in; a page change keeps the choice.
    let lastTheme = document.documentElement.classList.contains("dark");

    /** The colour the glass shows behind one element: an average over it. */
    const backdropOf = (
      el: Element,
      bounds: DOMRect,
      glass: number,
      base: RGBA | null,
      look: Look,
    ): number | null => {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      const left = Math.max(bounds.left + 1, box.left - BLUR_REACH);
      const right = Math.min(bounds.right - 1, box.right + BLUR_REACH);
      const top = Math.max(bounds.top + 1, box.top - BLUR_REACH);
      const bottom = Math.min(bounds.bottom - 1, box.bottom + BLUR_REACH);

      const columns = Math.min(
        MAX_COLUMNS,
        Math.max(2, Math.round((right - left) / COLUMN_EVERY)),
      );

      // Averaged as colours, not brightness, the way the blur mixes them.
      const sum: RGB = [0, 0, 0];
      let count = 0;
      for (let row = 0; row < ROWS; row++) {
        const y = top + ((bottom - top) * (row + 0.5)) / ROWS;
        for (let col = 0; col < columns; col++) {
          const x = left + ((right - left) * (col + 0.5)) / columns;
          const under = colorAt(x, y, root, base, look, schedule);
          if (!under) continue;
          for (let c = 0; c < 3; c++) sum[c] += under[c];
          count++;
        }
      }
      // Too little of it readable to judge.
      if (count < (ROWS * columns) / 2) return null;

      // What the glass shows: the page, washed with its white.
      return luminance(
        sum.map((c) => (c / count) * (1 - glass) + 255 * glass) as RGB,
      );
    };

    // While the page fades between themes, its colours are neither one nor
    // the other; judging the backdrop then would flash the wrong text colour.
    let settling = false;

    const update = () => {
      timer = undefined;
      lastLook = performance.now();
      if (settling) return;
      const isDark = document.documentElement.classList.contains("dark");
      const theme = isDark ? "dark" : "light";
      const glass = GLASS_WHITE[theme];

      // For each piece of text, its backdrop and its two possible colours.
      const look: Look = { backgrounds: new Map(), images: new Map() };
      const base = pageBackground(look);
      const bounds = root.getBoundingClientRect();
      const placed: { backdrop: number; own: number; swapped: number }[] = [];
      root
        .querySelectorAll<HTMLElement | SVGElement>("[data-adaptive-text]")
        .forEach((el) => {
          const backdrop = backdropOf(el, bounds, glass, base, look);
          if (backdrop === null) return;
          const kind =
            el.getAttribute("data-adaptive-text") === "muted"
              ? "muted"
              : "plain";
          const pair = TEXT[kind][theme];
          placed.push({
            backdrop,
            own: luminance(pair.own),
            swapped: luminance(pair.swapped),
          });
        });

      if (!placed.length) {
        setSwapped(false);
        return;
      }

      // How legible the worst-placed text would be with each set of colours.
      const ownContrast = Math.min(
        ...placed.map((p) => contrast(p.own, p.backdrop)),
      );
      const swappedContrast = Math.min(
        ...placed.map((p) => contrast(p.swapped, p.backdrop)),
      );

      // A theme change starts the choice afresh; otherwise the current colour
      // has to be clearly beaten to be replaced.
      const isSwapped =
        lastTheme === isDark && root.dataset.adaptive === "swapped";
      lastTheme = isDark;
      const swap = isSwapped
        ? ownContrast < swappedContrast * STICKINESS
        : swappedContrast > ownContrast * STICKINESS;

      setSwapped(swap);
    };

    // Straight away after a quiet spell, then no more than every INTERVAL_MS,
    // always with one more look after the last change so the final state is
    // judged. Run between frames rather than in them.
    function schedule() {
      if (timer !== undefined) return;
      const wait = Math.max(0, lastLook + INTERVAL_MS - performance.now());
      timer = setTimeout(update, wait);
    }

    // On a theme change, go back to the theme's own colours straight away
    // (what was right over this backdrop in one theme is wrong in the other),
    // and look again once the page has finished fading to the new theme.
    // Other class changes on <html> aren't theme changes, and are ignored.
    let settle: ReturnType<typeof setTimeout>;
    let wasDark = document.documentElement.classList.contains("dark");
    const onThemeChange = () => {
      const isDark = document.documentElement.classList.contains("dark");
      if (isDark === wasDark) return;
      wasDark = isDark;
      settling = true;
      delete root.dataset.adaptive;
      delete root.dataset.adaptiveFading;
      clearTimeout(settle);
      settle = setTimeout(() => {
        settling = false;
        schedule();
      }, THEME_SETTLE_MS);
    };

    const themeObserver = new MutationObserver(onThemeChange);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    // Content shifting under a still bar (images loading, sections opening),
    // and the bar itself moving into place as it appears.
    const layoutObserver = new ResizeObserver(schedule);
    layoutObserver.observe(document.body);
    root.addEventListener("animationend", schedule);

    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("load", schedule);
    schedule();

    return () => {
      clearTimeout(timer);
      clearTimeout(settle);
      clearTimeout(fadeEnd);
      delete root.dataset.adaptiveFading;
      themeObserver.disconnect();
      layoutObserver.disconnect();
      root.removeEventListener("animationend", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("load", schedule);
    };
    // A new page means a new backdrop (and new text to watch).
  }, [ref, router.asPath, active]);
};
