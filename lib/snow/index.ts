import type { SnowMessage } from "./snow.worker";
import type { SnowSize } from "./engine";

// Puts the snow canvas on the page and keeps it drawing only while it can be
// seen: shown (data-snow on <html>, which globals.css fades) and the tab in
// front. The drawing happens in a worker when the browser can do that, and on
// the main thread otherwise (see engine.ts).

const CANVAS_ID = "snow";
// Long enough for any browser to answer; one that can't is drawn without it.
const PROBE_TIMEOUT_MS = 1000;
// Device pixels per CSS pixel. Past 2 the flakes look no different.
const MAX_DPR = 2;

type Controls = {
  resize: (size: SnowSize) => void;
  setRunning: (running: boolean) => void;
};

let canvas: HTMLCanvasElement | null = null;
let controls: Controls | null = null;
let shown = false;
let stopTimer: ReturnType<typeof setTimeout> | undefined;
let size: SnowSize = { width: 0, height: 0, dpr: 1 };

const running = () => shown && document.visibilityState === "visible";

const update = () => controls?.setRunning(running());

const measure = (width: number, height: number): SnowSize => ({
  width,
  height,
  dpr: Math.min(window.devicePixelRatio || 1, MAX_DPR),
});

/** Resolves with a worker drawing on `target`, or null if it can't. */
const startWorker = (target: HTMLCanvasElement): Promise<Controls | null> =>
  new Promise((resolve) => {
    if (
      typeof Worker !== "function" ||
      typeof target.transferControlToOffscreen !== "function"
    ) {
      resolve(null);
      return;
    }

    let worker: Worker;
    try {
      worker = new Worker(new URL("./snow.worker.ts", import.meta.url));
    } catch {
      resolve(null);
      return;
    }

    const post = (message: SnowMessage, transfer: Transferable[] = []) =>
      worker.postMessage(message, transfer);
    const fail = () => {
      worker.terminate();
      resolve(null);
    };
    const timer = setTimeout(fail, PROBE_TIMEOUT_MS);

    worker.onerror = () => {
      clearTimeout(timer);
      fail();
    };
    worker.onmessage = ({ data }: MessageEvent<{ ok: boolean }>) => {
      clearTimeout(timer);
      worker.onmessage = null;
      if (!data.ok) {
        fail();
        return;
      }
      const offscreen = target.transferControlToOffscreen();
      post({ type: "start", canvas: offscreen, size }, [offscreen]);
      resolve({
        resize: (next) => post({ type: "resize", size: next }),
        setRunning: (next) => post({ type: "running", running: next }),
      });
    };
    post({ type: "probe" });
  });

const startOnMainThread = async (target: HTMLCanvasElement) => {
  const { createSnow } = await import("./engine");
  const snow = createSnow(target);
  snow.resize(size);
  return snow;
};

const create = () => {
  const target = document.createElement("canvas");
  target.id = CANVAS_ID;
  target.setAttribute("aria-hidden", "true");
  document.body.appendChild(target);
  size = measure(window.innerWidth, window.innerHeight);

  startWorker(target)
    .then((worker) => worker ?? startOnMainThread(target))
    .then((started) => {
      controls = started;
      // The worker started running with the first size; catch it up on any
      // change since, and on whether it should be running at all.
      controls.resize(size);
      update();
    })
    .catch(() => {
      // No snow, then; the page carries on without it.
    });

  // The canvas fills the viewport by CSS, so following its box follows the
  // viewport, including mobile toolbars coming and going.
  new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    const next = measure(width, height);
    if (
      next.width === size.width &&
      next.height === size.height &&
      next.dpr === size.dpr
    ) {
      return;
    }
    size = next;
    controls?.resize(size);
  }).observe(target);

  document.addEventListener("visibilitychange", update);
  return target;
};

/** Starts the snow (creating it the first time) as globals.css fades it in. */
export const showSnow = () => {
  clearTimeout(stopTimer);
  shown = true;
  if (!canvas) canvas = create();
  update();
  return canvas;
};

/** Stops drawing once the fade-out (`fadeMs` long) has finished. */
export const hideSnow = (fadeMs: number) => {
  clearTimeout(stopTimer);
  stopTimer = setTimeout(() => {
    shown = false;
    update();
  }, fadeMs);
};
