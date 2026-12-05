// Reads a shrunk copy of a picture's pixels for useAdaptiveText, off the main
// thread. Post photos can be several megapixels, and decoding one there (which
// drawing it, even from a bitmap, ends up doing) held up scrolling for most of
// a tenth of a second.

export type PixelsRequest = {
  id: number;
  src: string;
  width: number;
  height: number;
};

export type PixelsResponse =
  | { id: number; status: "ok"; data: Uint8ClampedArray }
  // Couldn't be fetched (another origin without CORS, say): no use retrying.
  | { id: number; status: "unreadable" }
  // This browser can't do it here; the page can try the old way.
  | { id: number; status: "unsupported" };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<PixelsRequest>) => void) | null;
  postMessage: (message: PixelsResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = async ({ data: { id, src, width, height } }) => {
  let blob: Blob;
  try {
    const response = await fetch(src, { mode: "cors" });
    if (!response.ok) throw new Error(`${response.status}`);
    blob = await response.blob();
  } catch {
    scope.postMessage({ id, status: "unreadable" });
    return;
  }

  try {
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: width,
      resizeHeight: height,
      resizeQuality: "low",
    });
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, width, height);
    scope.postMessage({ id, status: "ok", data }, [data.buffer]);
  } catch {
    scope.postMessage({ id, status: "unsupported" });
  }
};
