// The December snow, drawn on one canvas. It used to be the embed.im script:
// 199 elements, each with its own CSS animation, which made the browser
// recalculate styles for every flake on every frame and cost more main-thread
// time than the rest of a post page put together. This draws the same snow
// (same count, sizes, colours, speeds and paths) with a handful of canvas calls
// a frame, and runs in a worker where the browser allows it (see snow.worker.ts)
// so none of that time is spent on the thread that scrolls the page.

type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export type SnowSize = { width: number; height: number; dpr: number };

type Flake = {
  /** Column it starts in, as a fraction of the viewport width. */
  x: number;
  /** How far it sways by the turn, as a fraction of the viewport width. */
  sway: number;
  /** When it turns, as a fraction of the fall (and of the viewport height). */
  turn: number;
  /** Diameter in CSS pixels. */
  size: number;
  opacity: number;
  sprite: number;
  /** Seconds to fall the whole way. */
  duration: number;
  /** Seconds into its fall at time 0, so the screen starts full. */
  offset: number;
};

// As embed.im drew them: one in four is a shaded flake, the rest flat.
const COLOURS = ["gradient", "#dbf2fd", "#d8f8ff", "#b8ddfa"];
const COUNT = 199;
// The largest flake, in CSS pixels. It starts this far above the top.
const MAX_SIZE = 10;
// Sprites are drawn once at this many device pixels and scaled down per flake.
const SPRITE_SIZE = 32;

const random = (min: number, max: number) => Math.random() * (max - min) + min;
const randomInt = (min: number, max: number) =>
  Math.floor(random(min, max + 1));

const makeFlakes = (): Flake[] =>
  Array.from({ length: COUNT }, () => {
    const duration = randomInt(10, 30);
    return {
      x: random(0, 1),
      sway: random(-0.1, 0.1),
      turn: randomInt(3, 8) / 10,
      size: random(0, MAX_SIZE),
      opacity: random(0.0001, 1),
      sprite: randomInt(0, COLOURS.length - 1),
      duration,
      offset: randomInt(0, 30),
    };
  });

const makeCanvas = (size: number): Canvas => {
  if (typeof OffscreenCanvas === "function") {
    return new OffscreenCanvas(size, size);
  }
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  return canvas;
};

// Each colour drawn once as a round flake; every frame only copies them.
const makeSprites = () =>
  COLOURS.map((colour) => {
    const sprite = makeCanvas(SPRITE_SIZE);
    const ctx = sprite.getContext("2d") as Context;
    const r = SPRITE_SIZE / 2;
    if (colour === "gradient") {
      // CSS's `radial-gradient(circle at top left, …)` reaches to the far
      // corner of the flake's square box.
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, SPRITE_SIZE * Math.SQRT2);
      gradient.addColorStop(0, "#dcf2fd");
      gradient.addColorStop(1, "#60b4f2");
      ctx.fillStyle = gradient;
    } else {
      ctx.fillStyle = colour;
    }
    ctx.beginPath();
    ctx.arc(r, r, r, 0, Math.PI * 2);
    ctx.fill();
    return sprite;
  });

export const createSnow = (canvas: Canvas) => {
  const ctx = canvas.getContext("2d") as Context;
  const flakes = makeFlakes();
  const sprites = makeSprites();
  const raf: (callback: (now: number) => void) => number =
    globalThis.requestAnimationFrame.bind(globalThis);
  const caf: (handle: number) => void =
    globalThis.cancelAnimationFrame.bind(globalThis);

  let width = 0;
  let height = 0;
  let dpr = 1;
  let frame = 0;
  let running = false;

  const draw = (now: number) => {
    const seconds = now / 1000;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    for (const flake of flakes) {
      if (flake.size < 0.25 || flake.opacity < 0.02) continue;

      // Straight lines from just above the top, out by its sway at the turn,
      // then back by half that sway to just below the bottom.
      const t = ((seconds + flake.offset) % flake.duration) / flake.duration;
      let x: number;
      let y: number;
      if (t < flake.turn) {
        const p = t / flake.turn;
        x = flake.x + flake.sway * p;
        y = -MAX_SIZE + (flake.turn * height + MAX_SIZE) * p;
      } else {
        const p = (t - flake.turn) / (1 - flake.turn);
        x = flake.x + flake.sway * (1 - p / 2);
        y = flake.turn * height + (1.05 * height - flake.turn * height) * p;
      }

      // Centred where embed.im's 10px box centred, scaled down from there.
      const cx = x * width + MAX_SIZE / 2;
      const cy = y - MAX_SIZE / 2;
      const r = flake.size / 2;
      if (cx + r < 0 || cx - r > width || cy + r < 0 || cy - r > height) {
        continue;
      }

      ctx.globalAlpha = flake.opacity;
      ctx.drawImage(sprites[flake.sprite], cx - r, cy - r, flake.size, flake.size);
    }
    ctx.globalAlpha = 1;
  };

  const tick = (now: number) => {
    draw(now);
    frame = raf(tick);
  };

  return {
    resize(size: SnowSize) {
      width = size.width;
      height = size.height;
      dpr = size.dpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    },
    setRunning(next: boolean) {
      if (next === running) return;
      running = next;
      if (running) frame = raf(tick);
      else caf(frame);
    },
  };
};
