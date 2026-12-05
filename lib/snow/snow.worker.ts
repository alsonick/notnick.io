import { createSnow, SnowSize } from "./engine";

// Draws the snow off the main thread (see engine.ts). The page first asks
// whether this worker can (some browsers draw on canvases in workers but give
// them no animation frames), then hands over the canvas.

export type SnowMessage =
  | { type: "probe" }
  | { type: "start"; canvas: OffscreenCanvas; size: SnowSize }
  | { type: "resize"; size: SnowSize }
  | { type: "running"; running: boolean };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<SnowMessage>) => void) | null;
  postMessage: (message: { type: "probe"; ok: boolean }) => void;
  requestAnimationFrame?: unknown;
};

let snow: ReturnType<typeof createSnow> | undefined;

scope.onmessage = ({ data }) => {
  switch (data.type) {
    case "probe": {
      let ok = typeof scope.requestAnimationFrame === "function";
      try {
        ok &&= !!new OffscreenCanvas(1, 1).getContext("2d");
      } catch {
        ok = false;
      }
      scope.postMessage({ type: "probe", ok });
      break;
    }
    case "start":
      snow = createSnow(data.canvas);
      snow.resize(data.size);
      snow.setRunning(true);
      break;
    case "resize":
      snow?.resize(data.size);
      break;
    case "running":
      snow?.setRunning(data.running);
      break;
  }
};
