// Turns each finished blog post and note into an MP3 read aloud by an OpenAI
// voice model (over the Realtime API), so readers can listen instead.
//
//   yarn audio                    every post whose text changed since last run
//   yarn audio blog/some-slug     just that post (any number of them)
//   yarn audio --dry-run          print what would be read, call nothing
//   yarn audio --force            regenerate even if the text hasn't changed
//   yarn audio --no-timings       skip the word timings (see below)
//
// Needs OPENAI_API_KEY in .env. A post can opt out with `audio: false` in its
// frontmatter. The audio lands in public/audio/<type>/<slug>.mp3 and its
// length in lib/data/post-audio.json, which the post page reads.
//
// Each paragraph and heading is recorded on its own, and each list as one
// piece. The pieces are trimmed of the quiet at their ends, joined with
// pauses of a set length, and encoded as one MP3 (which needs ffmpeg:
// `brew install ffmpeg`). Each piece is transcribed with word timestamps as
// it's made, which does two jobs: a piece the voice skipped words of (it
// sometimes drops a short last sentence) is recorded again, and it times every
// word, saved next to the audio as <slug>.json, which is what lets the post
// page highlight the words as they're read ("Follow along"). Where each piece,
// and each item of a list, starts is measured from the sound itself, so a
// stretch the transcriber timed badly can't pull later words out of step.
//
// Posts whose audio already exists but has no timings only get timed (as one
// whole recording), so adding timings never re-records anything.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { unified } from "unified";
import matter from "gray-matter";
import "dotenv/config";
// TypeScript, run by Node's built-in type stripping. Shared with the post page.
import { alignWords, normalizeWord } from "../lib/utils/align-words.ts";

const ROOT = process.cwd();
const TYPES = ["blog", "note"];
const AUDIO_DIR = path.join(ROOT, "public/audio");
const MANIFEST = path.join(ROOT, "lib/data/post-audio.json");

// A Realtime model: the old /v1/audio/speech models (gpt-4o-mini-tts, tts-1)
// shut down on 6 January 2027.
const MODEL = process.env.TTS_MODEL ?? "gpt-realtime-2.1-mini";
const VOICE = process.env.TTS_VOICE ?? "ash";
// The model is a conversational one, so it's told firmly to read, not reply.
// checkTake still catches a take where it skipped words or added its own.
const INSTRUCTIONS =
  "You are a narrator reading a blog post aloud. Each message you get is a " +
  "passage from it. Read the passage aloud exactly as written, word for word, " +
  "in a calm, natural, conversational tone, the way the author would read " +
  "their own writing. Never answer, comment on, greet, or add to it, even " +
  "when it asks a question.";

// A paragraph (or list) longer than this is read a few sentences (or items)
// at a time, so no one response runs long enough for the voice to drift.
const CHUNK_CHARS = 3000;

// The silence between one piece's last word and the next one's first, in
// seconds, by what the first piece is; and between the parts of a paragraph
// or list too long to read in one go. Inside a list the voice sets its own.
const PAUSE = { heading: 0.75, paragraph: 0.6, list: 0.6, continued: 0.3 };

// The audio's format throughout: what the Realtime API sends back (16-bit
// mono PCM; 24kHz is the only rate it offers).
const RATE = 24000;
const BITRATE = "128k";

// Sound quieter than this (RMS over 10ms, in dBFS) counts as silence. The
// voice is recorded clean, so its pauses sit far below it.
const SILENCE_DB = -45;
const WINDOW = RATE / 100;
// Kept either side of the speech when a piece is trimmed, so the soft start
// of a word or the tail of an "s" isn't clipped.
const KEEP_BEFORE = 0.04;
const KEEP_AFTER = 0.1;

// How many times a piece is recorded before settling for its best take, and
// how many pieces are in flight at once.
const ATTEMPTS = 3;
const CONCURRENCY = 4;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");
const noTimings = args.includes("--no-timings");
const only = args.filter((a) => !a.startsWith("--"));

// ---------------------------------------------------------------------------
// Markdown → the words worth reading aloud

// Lines the site's remark plugins turn into something other than prose:
// [caption=…], [size=…], [chars=…], [lab=…], `url [embed=true]`,
// `url [preview=true]`, and a URL alone on its line (tweets, GitHub issues).
const DIRECTIVE_LINES = [
  /^\[\s*[a-z]+\s*=.*\]$/i,
  /^\S+\s*\[\s*(embed|preview)\s*=\s*true\s*\]$/i,
  /^<?https?:\/\/\S+>?$/i,
];

const isDirective = (line) => DIRECTIVE_LINES.some((re) => re.test(line));

const inlineText = (node) => {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return node.value;
    case "break":
      return "\n";
    case "image":
    case "imageReference":
    case "footnoteReference":
    case "html":
      return "";
    default:
      return (node.children ?? []).map(inlineText).join("");
  }
};

const tidy = (text) => text.replace(/\s+/g, " ").trim();

// A heading with no closing punctuation would run straight into the next
// sentence, so it gets a full stop to make the voice pause.
const endSentence = (text) => (/[.!?:]$/.test(text) ? text : `${text}.`);

// Section metadata (see lib/remark/section-meta.ts), which the site hides:
//
//   ---
//   finished: true
//   ---
//
// That parses as rule / paragraph / rule, or, with no blank lines, as rule /
// setext heading (the closing `---` becomes the heading's underline). Returns
// how many nodes the fence spans, or 0 if `children[start]` isn't one.
const META_LINE = /^[\w-]+\s*:\s*.+$/;

const metaFenceLength = (children, start) => {
  if (children[start]?.type !== "thematicBreak") return 0;

  let sawMeta = false;
  for (let j = start + 1; j <= start + 5 && j < children.length; j++) {
    const node = children[j];
    if (node.type === "thematicBreak") return sawMeta ? j - start + 1 : 0;
    if (node.type !== "paragraph" && node.type !== "heading") return 0;

    const lines = inlineText(node)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length || !lines.every((line) => META_LINE.test(line))) return 0;
    sawMeta = true;
    if (node.type === "heading") return j - start + 1;
  }
  return 0;
};

// Each block is { text, kind }: kind is "heading", "paragraph" or "item" (a
// list item), which sets the pause after it.
const childBlocks = (children = [], kind = "paragraph") => {
  const blocks = [];
  for (let i = 0; i < children.length; i++) {
    const skip = metaFenceLength(children, i);
    if (skip) {
      i += skip - 1;
      continue;
    }
    blocks.push(...blocksOf(children[i], kind));
  }
  return blocks;
};

const blocksOf = (node, kind = "paragraph") => {
  switch (node.type) {
    case "heading": {
      const text = tidy(inlineText(node));
      return text ? [{ text: endSentence(text), kind: "heading" }] : [];
    }
    case "paragraph": {
      const text = tidy(
        inlineText(node)
          .split("\n")
          .filter((line) => !isDirective(line.trim()))
          .join(" "),
      );
      return text ? [{ text, kind }] : [];
    }
    case "listItem":
      return childBlocks(node.children, "item");
    // Code, tables, raw HTML (embeds, <audio>, <img>), images, rules and
    // footnote bodies don't make sense spoken.
    case "code":
    case "table":
    case "html":
    case "thematicBreak":
    case "definition":
    case "footnoteDefinition":
    case "yaml":
      return [];
    default:
      return childBlocks(node.children, kind);
  }
};

/** The post as the blocks to read, the title first. */
export const extractBlocks = (markdown, title) => {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  const blocks = blocksOf(tree).map((b) => ({
    ...b,
    text: /[.!?:;,)"'”’]$/.test(b.text) ? b.text : `${b.text}.`,
  }));

  // Most posts open with a heading that repeats the title.
  const heading = endSentence(tidy(title));
  if (blocks[0]?.text.toLowerCase() === heading.toLowerCase()) blocks.shift();

  return [{ text: heading, kind: "heading" }, ...blocks];
};

/** Everything read aloud, a blank line between blocks. */
export const extractSpeech = (markdown, title) =>
  extractBlocks(markdown, title)
    .map((b) => b.text)
    .join("\n\n");

const words = (text) => text.split(/\s+/).filter(Boolean);

/**
 * The blocks as the pieces they're recorded in. Each heading and paragraph is
 * a piece; a run of list items is one piece read as a list, one item a line,
 * which keeps the voice's natural rhythm through it. Anything longer than one
 * request can take is split, a paragraph between sentences and a list between
 * items. Each piece's `segments` are its words, one array per item (or just
 * one, for a paragraph).
 */
export const piecesOf = (blocks) => {
  const groups = [];
  for (const block of blocks) {
    const last = groups.at(-1);
    if (block.kind === "item" && last?.kind === "list") last.items.push(block.text);
    else if (block.kind === "item") groups.push({ kind: "list", items: [block.text] });
    else groups.push({ kind: block.kind, items: [block.text] });
  }

  const pieces = [];
  for (const group of groups) {
    // What one request reads: whole items, or a paragraph's sentences.
    const units =
      group.kind === "list" || group.items[0].length <= CHUNK_CHARS
        ? group.items
        : (group.items[0].match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? group.items)
            .map((sentence) => sentence.trim())
            .filter(Boolean);

    const parts = [];
    let current = [];
    let length = 0;
    for (const unit of units) {
      if (current.length && length + unit.length > CHUNK_CHARS) {
        parts.push(current);
        current = [];
        length = 0;
      }
      current.push(unit);
      length += unit.length + 1;
    }
    if (current.length) parts.push(current);

    parts.forEach((part, i) => {
      const isList = group.kind === "list";
      pieces.push({
        kind: group.kind,
        text: part.join(isList ? "\n" : " "),
        segments: isList ? part.map(words) : [part.flatMap(words)],
        continues: i < parts.length - 1,
      });
    });
  }

  // Splitting mustn't lose or reorder a word.
  const before = blocks.flatMap((b) => words(b.text)).join(" ");
  const after = pieces.flatMap((p) => p.segments.flat()).join(" ");
  if (before !== after) throw new Error("Splitting the post into pieces lost words");
  return pieces;
};

// ---------------------------------------------------------------------------
// MP3 length, by walking the frame headers

const BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = {
  1: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  2.5: [11025, 12000, 8000],
};

/** Every frame in the file: where it starts, how long it is, and its length in seconds. */
export const mp3Frames = (buf) => {
  const frames = [];
  let i = 0;
  // Skip an ID3v2 tag; its size is stored 7 bits to a byte.
  if (buf.toString("latin1", 0, 3) === "ID3") {
    i = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }

  while (i + 4 <= buf.length) {
    const b1 = buf[i + 1];
    const b2 = buf[i + 2];
    const isSync = buf[i] === 0xff && (b1 & 0xe0) === 0xe0;
    const versionBits = (b1 >> 3) & 3;
    const layerBits = (b1 >> 1) & 3;
    const bitrateIndex = b2 >> 4;
    const rateIndex = (b2 >> 2) & 3;

    if (
      !isSync ||
      versionBits === 1 ||
      layerBits !== 1 || // Layer III only
      bitrateIndex === 0 ||
      bitrateIndex === 15 ||
      rateIndex === 3
    ) {
      i += 1;
      continue;
    }

    const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
    const bitrate = BITRATES[version === 1 ? 1 : 2][bitrateIndex] * 1000;
    const sampleRate = SAMPLE_RATES[version][rateIndex];
    const samples = version === 1 ? 1152 : 576;
    const padding = (b2 >> 1) & 1;
    const length = Math.floor(((samples / 8) * bitrate) / sampleRate) + padding;

    frames.push({ offset: i, length, seconds: samples / sampleRate, bitrate, sampleRate, samples });
    i += length;
  }
  return frames;
};

// ---------------------------------------------------------------------------
// Decoded audio: 16-bit mono samples at RATE, through ffmpeg

const ffmpeg = (args, input) => {
  const run = spawnSync("ffmpeg", ["-v", "error", ...args], {
    input,
    maxBuffer: 1 << 30,
  });
  if (run.error?.code === "ENOENT") {
    throw new Error("ffmpeg isn't installed, and recording needs it: brew install ffmpeg");
  }
  if (run.status !== 0) throw new Error(`ffmpeg: ${run.stderr.toString()}`);
  return run.stdout;
};

/** Samples as one MP3, written through a file so it gets a proper header. */
const encode = (samples) => {
  const out = path.join(os.tmpdir(), `post-audio-${process.pid}-${Date.now()}.mp3`);
  try {
    ffmpeg(
      ["-f", "s16le", "-ar", `${RATE}`, "-ac", "1", "-i", "pipe:0",
        "-c:a", "libmp3lame", "-b:a", BITRATE, "-y", out],
      Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
    );
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(out, { force: true });
  }
};

/** Samples as a WAV file, for the transcriber. */
const wav = (samples) => {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

/**
 * Where there's sound: the first and last moment of it, and every quiet
 * stretch in between, in seconds.
 */
const findSpeech = (samples) => {
  const threshold = 32768 * 10 ** (SILENCE_DB / 20);
  const loud = [];
  for (let at = 0; at < samples.length; at += WINDOW) {
    let sum = 0;
    const end = Math.min(samples.length, at + WINDOW);
    for (let i = at; i < end; i++) sum += samples[i] * samples[i];
    loud.push(Math.sqrt(sum / (end - at)) > threshold);
  }
  const first = loud.indexOf(true);
  if (first === -1) return null;
  const last = loud.lastIndexOf(true);

  const gaps = [];
  let quietFrom = -1;
  for (let w = first; w <= last; w++) {
    if (!loud[w] && quietFrom === -1) quietFrom = w;
    if (loud[w] && quietFrom !== -1) {
      gaps.push({ start: (quietFrom * WINDOW) / RATE, end: (w * WINDOW) / RATE });
      quietFrom = -1;
    }
  }
  return {
    start: (first * WINDOW) / RATE,
    end: ((last + 1) * WINDOW) / RATE,
    gaps,
  };
};

export const mp3Duration = (buf) =>
  Math.round(mp3Frames(buf).reduce((total, f) => total + f.seconds, 0));

/**
 * The file cut at frame boundaries into pieces of at most `maxBytes`, each
 * with how far into the whole file it starts.
 */
export const splitMp3 = (buf, maxBytes) => {
  const pieces = [];
  let start = null;
  let end = 0;
  let at = 0;
  let pieceAt = 0;

  for (const frame of mp3Frames(buf)) {
    if (start !== null && frame.offset + frame.length - start > maxBytes) {
      pieces.push({ buf: buf.subarray(start, end), at: pieceAt });
      start = null;
    }
    if (start === null) {
      start = frame.offset;
      pieceAt = at;
    }
    end = frame.offset + frame.length;
    at += frame.seconds;
  }
  if (start !== null) pieces.push({ buf: buf.subarray(start, end), at: pieceAt });
  return pieces;
};

// ---------------------------------------------------------------------------
// OpenAI

// `makeBody` is called again on each retry, since a form can't be resent.
const openai = async (endpoint, makeBody, attempt = 1) => {
  const body = makeBody();
  const res = await fetch(`https://api.openai.com/v1/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });

  if (res.ok) return res;

  const text = await res.text();

  // A 429 is usually a rate limit worth waiting out, but running out of
  // credit comes back as a 429 too, and no amount of waiting fixes that.
  if (/insufficient_quota|credit_balance_exhausted/.test(text)) {
    throw new Error(
      "OpenAI account is out of credit. Add some at " +
        "https://platform.openai.com/settings/organization/billing/ and rerun.",
    );
  }

  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
    return openai(endpoint, makeBody, attempt + 1);
  }
  throw new Error(`OpenAI ${res.status}: ${text}`);
};

// A response that hasn't finished in this long is given up on and retried.
const SPEAK_TIMEOUT = 120_000;

class RetryableError extends Error {}

/** One response from the Realtime API: `input` read aloud, as samples at RATE. */
const speakOnce = (input) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${MODEL}`, {
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    });
    const chunks = [];
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new RetryableError("Realtime response timed out")),
      SPEAK_TIMEOUT,
    );
    const send = (event) => ws.send(JSON.stringify(event));

    ws.onopen = () => {
      send({
        type: "session.update",
        session: {
          type: "realtime",
          output_modalities: ["audio"],
          instructions: INSTRUCTIONS,
          audio: {
            output: { voice: VOICE, format: { type: "audio/pcm", rate: RATE } },
          },
        },
      });
      send({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: input }],
        },
      });
      send({ type: "response.create" });
    };

    ws.onmessage = ({ data }) => {
      const event = JSON.parse(data);
      if (event.type === "response.output_audio.delta") {
        chunks.push(Buffer.from(event.delta, "base64"));
      } else if (event.type === "error") {
        const { code, message } = event.error ?? {};
        // Running out of credit isn't something waiting fixes.
        if (/insufficient_quota|credit_balance_exhausted/.test(`${code} ${message}`)) {
          finish(
            new Error(
              "OpenAI account is out of credit. Add some at " +
                "https://platform.openai.com/settings/organization/billing/ and rerun.",
            ),
          );
        } else {
          finish(new RetryableError(`OpenAI Realtime error: ${code}: ${message}`));
        }
      } else if (event.type === "response.done") {
        const { status, status_details } = event.response;
        // "incomplete" still has audio, and checkTake judges whether it's enough.
        if (status === "completed" || status === "incomplete") {
          const raw = Buffer.concat(chunks);
          finish(null, new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1).slice());
        } else {
          finish(
            new RetryableError(
              `OpenAI Realtime response ${status}: ${JSON.stringify(status_details)}`,
            ),
          );
        }
      }
    };

    ws.onerror = (e) =>
      finish(new RetryableError(`Realtime connection failed: ${e.message ?? e.type}`));
    ws.onclose = ({ code, reason }) =>
      finish(new RetryableError(`Realtime connection closed (${code}) ${reason}`));
  });

// Emoji are left out of what's sent to be read: the voice either skips them
// or names them ("folded hands"), and neither helps. They stay in the text the
// timings are made against, where they just never get matched.
const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu;

/** `input` read aloud, retrying with backoff when the connection or response fails. */
const speak = async (input, attempt = 1) => {
  try {
    return await speakOnce(input.replace(EMOJI, "").replace(/\s+([.!?,;:])/g, "$1"));
  } catch (err) {
    if (!(err instanceof RetryableError) || attempt >= 5) throw err;
    await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
    return speak(input, attempt + 1);
  }
};

// The transcription endpoint takes files up to 25 MB.
const MAX_UPLOAD = 24 * 1024 * 1024;

/**
 * When each word is heard in the recording. Only whisper-1 gives timestamps
 * per word. It's told nothing about the text: its job is the timing, and the
 * words it hears are lined back up with the post's own afterwards.
 */
const transcribeFile = async (buf, type, name, at = 0) => {
  const res = await openai("audio/transcriptions", () => {
    const form = new FormData();
    form.append("file", new Blob([buf], { type }), name);
    form.append("model", "whisper-1");
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    return form;
  });
  const { words: heard = [] } = await res.json();
  return heard.map((w) => ({ word: w.word, start: w.start + at, end: w.end + at }));
};

/** A whole MP3, in parts if it's too big to send at once. */
const transcribe = async (audio) => {
  const heard = [];
  for (const piece of splitMp3(audio, MAX_UPLOAD)) {
    heard.push(...(await transcribeFile(piece.buf, "audio/mpeg", "audio.mp3", piece.at)));
  }
  return heard;
};

// A word that ends a sentence: "done.", "really?!", "(see above).", "“no.”"
const SENTENCE_END = /[.!?]["'”’)\]]*$/;

/** Index of the first word of each sentence, across all the blocks. */
const sentenceStarts = (blocks) => {
  const sentences = [];
  let index = 0;
  for (const block of blocks) {
    block.forEach((word, i) => {
      if (i === 0 || SENTENCE_END.test(block[i - 1])) sentences.push(index + i);
    });
    index += block.length;
  }
  return sentences;
};

/**
 * Gives every word without a time one between its timed neighbours, in
 * proportion to how long the words are, so a long word gets longer than "a".
 * `from` and `to` are the outer edges, for words before the first timed one
 * and after the last.
 */
const fillGaps = (starts, words, from, to) => {
  const weight = (w) => normalizeWord(w).length + 1;
  let before = -1;
  for (let i = 0; i <= starts.length; i++) {
    if (i < starts.length && starts[i] === null) continue;
    if (i - before > 1) {
      // Words before+1 … i-1 have no time. They, and the timed word before
      // them, share the stretch up to the next timed word.
      const first = before === -1 ? 0 : before;
      const left = before === -1 ? from : starts[before];
      const right = i === starts.length ? to : starts[i];
      const span = words.slice(first, i).map(weight);
      const total = span.reduce((a, b) => a + b, 0);
      let run = 0;
      for (let k = first; k < i; k++) {
        if (k > before) starts[k] = left + ((right - left) * run) / total;
        run += span[k - first];
      }
    }
    before = i;
  }
  for (let i = 1; i < starts.length; i++) {
    starts[i] = Math.max(starts[i], starts[i - 1]);
  }
  return starts;
};

/**
 * How well a recording of `text` matches it, going by what the transcriber
 * heard: the share of the words it heard, whether it heard the last few
 * (the voice's usual slip is stopping early), and whether it heard far more
 * than was written (the voice ad-libbing).
 */
const checkTake = (text, heard) => {
  const expected = words(text);
  const pairs = alignWords(
    expected,
    heard.map((h) => h.word),
  );
  const matchable = expected
    .map((w, i) => (normalizeWord(w) ? i : -1))
    .filter((i) => i !== -1);
  const matched = matchable.filter((i) => pairs[i] !== -1).length;
  const share = matchable.length ? matched / matchable.length : 1;
  const tail = matchable.slice(-3);
  const heardEnd = tail.length === 0 || tail.some((i) => pairs[i] !== -1);
  const extra = heard.length > matchable.length * 1.5 + 3;

  // Very short pieces are hard for the transcriber, so ask less of them.
  const ok =
    !extra &&
    (matchable.length <= 2 ? matched > 0 : share >= 0.6 && heardEnd);
  return { ok, share, pairs, score: share + (heardEnd ? 1 : 0) - (extra ? 2 : 0) };
};

/**
 * Records one piece, trims the quiet off its ends, and transcribes it; and
 * records it again (up to ATTEMPTS times) if words went missing, keeping the
 * best take.
 */
const recordPiece = async (piece, label) => {
  let best = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const decoded = await speak(piece.text);
    const found = findSpeech(decoded);
    const from = found ? Math.max(0, Math.floor((found.start - KEEP_BEFORE) * RATE)) : 0;
    const to = found
      ? Math.min(decoded.length, Math.ceil((found.end + KEEP_AFTER) * RATE))
      : decoded.length;
    const samples = decoded.subarray(from, to);
    // Measured again on the trimmed audio, so its times line up with it.
    const speech = findSpeech(samples) ?? { start: 0, end: samples.length / RATE, gaps: [] };
    const heard = await transcribeFile(wav(samples), "audio/wav", "audio.wav");

    const check = checkTake(piece.text, heard);
    if (!best || check.score > best.check.score) best = { samples, speech, heard, check };
    if (check.ok) break;
    console.log(
      `  ${label}: take ${attempt} missed words (heard ${Math.round(check.share * 100)}%)` +
        `${attempt < ATTEMPTS ? ", recording again" : ", keeping the best take"}: ` +
        `"${piece.text.slice(0, 60).replace(/\n/g, " / ")}${piece.text.length > 60 ? "…" : ""}"`,
    );
  }
  return best;
};

// A quiet stretch at least this long is a pause between words; anything
// shorter is the hush inside one (the stop in "shipped").
const PAUSE_AT_LEAST = 0.15;

// A word that a pause most likely comes before: after punctuation, or the
// first word of a list item.
const AFTER_PUNCTUATION = /[,.!?:;)"'”’—–]$/;

// For pairing pauses with words (see pieceStarts), in seconds of how far the
// transcriber's time is from the pause: what a word not after punctuation
// adds, what leaving a pause unpaired costs, and the furthest it can be off.
const UNLIKELY = 0.3;
const UNPAIRED = 0.8;
const MAX_OFF = 1.5;

/**
 * When each word of a piece starts, in seconds from the start of the piece.
 *
 * The transcriber's times are close but can be late by most of a second after
 * a pause, or give two words the same start. The sound itself is exact about
 * one thing: where each pause ends, a word begins. So each pause is paired
 * with the word it most likely comes before, going by the transcriber's rough
 * times (words after punctuation first, the longest pauses first, always in
 * order), and that word starts exactly where the sound comes back. The other
 * words keep the transcriber's time where it fits between those, and the rest
 * are spaced out by length.
 */
const pieceStarts = (piece, take) => {
  const all = piece.segments.flat();
  const { speech } = take;

  const heardAt = Array.from(take.check.pairs, (j) =>
    j === -1 ? null : take.heard[j].start,
  );
  for (let k = 1; k < heardAt.length; k++) {
    if (heardAt[k] !== null && heardAt[k - 1] !== null && heardAt[k] - heardAt[k - 1] < 0.06) {
      heardAt[k] = null;
    }
  }
  const rough = fillGaps([...heardAt], all, speech.start, speech.end);

  const itemStarts = new Set();
  let index = 0;
  for (const segment of piece.segments) {
    itemStarts.add(index);
    index += segment.length;
  }
  const likely = all.map(
    (_, i) => i > 0 && (itemStarts.has(i) || AFTER_PUNCTUATION.test(all[i - 1])),
  );

  // Every real pause ends where some word begins. Pair the pauses with the
  // words, in order, so that the transcriber's times are off by as little as
  // possible in all, a word not after punctuation counting as a little
  // further off, and a pause left unpaired costing more than any likely
  // pairing (dynamic programming, like lining up two sequences).
  const pauses = speech.gaps.filter((g) => g.end - g.start >= PAUSE_AT_LEAST);
  const P = pauses.length;
  const W = all.length;
  const cost = (p, w) => {
    // The transcriber tends to start the word after a pause where the pause
    // begins, so anywhere in the pause counts as right on it.
    const { start, end } = pauses[p];
    const off = rough[w] < start ? start - rough[w] : Math.max(0, rough[w] - end);
    return off > MAX_OFF ? Infinity : off + (likely[w] ? 0 : UNLIKELY);
  };
  // best[p][w]: least cost with the first p pauses placed among words 1 … w-1.
  const best = new Float64Array((P + 1) * (W + 1)).fill(Infinity);
  const how = new Uint8Array((P + 1) * (W + 1)); // 1 word unused, 2 paired, 3 pause skipped
  const at = (p, w) => p * (W + 1) + w;
  best[at(0, 1)] = 0;
  for (let p = 0; p <= P; p++) {
    for (let w = 1; w <= W; w++) {
      const here = best[at(p, w)];
      if (here === Infinity) continue;
      if (w < W && here < best[at(p, w + 1)]) {
        best[at(p, w + 1)] = here;
        how[at(p, w + 1)] = 1;
      }
      if (p < P && w < W && here + cost(p, w) < best[at(p + 1, w + 1)]) {
        best[at(p + 1, w + 1)] = here + cost(p, w);
        how[at(p + 1, w + 1)] = 2;
      }
      if (p < P && here + UNPAIRED < best[at(p + 1, w)]) {
        best[at(p + 1, w)] = here + UNPAIRED;
        how[at(p + 1, w)] = 3;
      }
    }
  }
  const anchors = new Map([[0, speech.start]]);
  for (let p = P, w = W; p > 0 || w > 1; ) {
    const step = how[at(p, w)];
    if (step === 2) anchors.set(w - 1, pauses[p - 1].end);
    if (step === 1) w--;
    else if (step === 2) (p--, w--);
    else if (step === 3) p--;
    else break;
  }

  // Between two anchors, a transcriber's time outside them is wrong.
  const fixed = [...anchors].sort((a, b) => a[0] - b[0]);
  const starts = heardAt.map((t, i) => {
    if (anchors.has(i)) return anchors.get(i);
    if (t === null) return null;
    const before = fixed.findLast(([k]) => k < i);
    const after = fixed.find(([k]) => k > i);
    return (before && t <= before[1]) || (after && t >= after[1]) ? null : t;
  });
  fillGaps(starts, all, speech.start, speech.end);
  return starts;
};

/** Runs `work` over `items`, a few at a time, keeping their order. */
const pool = async (items, limit, work) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

/**
 * Records the blocks piece by piece and joins them, with a set pause between
 * each. Returns the audio and its timings: every word, when it starts, and
 * which words start a sentence.
 */
export const record = async (blocks) => {
  const pieces = piecesOf(blocks);
  let done = 0;
  const takes = await pool(pieces, CONCURRENCY, async (piece, i) => {
    const take = await recordPiece(piece, `piece ${i + 1}`);
    process.stdout.write(`  ${++done}/${pieces.length} pieces\r`);
    return take;
  });

  const parts = [];
  const starts = [];
  let at = 0; // in samples
  let matched = 0;
  takes.forEach((take, i) => {
    if (i > 0) {
      const prior = pieces[i - 1];
      const pause = prior.continues ? PAUSE.continued : PAUSE[prior.kind];
      // The trimmed ends already hold a little quiet; the pause tops it up.
      const quiet = KEEP_AFTER + KEEP_BEFORE;
      const gap = new Int16Array(Math.round(Math.max(0, pause - quiet) * RATE));
      parts.push(gap);
      at += gap.length;
    }
    starts.push(...pieceStarts(pieces[i], take).map((s) => s + at / RATE));
    parts.push(take.samples);
    at += take.samples.length;
    matched += take.check.share * pieces[i].segments.flat().length;
  });

  const samples = new Int16Array(at);
  let offset = 0;
  for (const part of parts) {
    samples.set(part, offset);
    offset += part.length;
  }

  const all = blocks.map((b) => words(b.text));
  return {
    audio: encode(samples),
    timings: {
      words: all.flat(),
      starts: starts.map((s) => Math.round(s * 100) / 100),
      sentences: sentenceStarts(all),
    },
    matched: matched / Math.max(1, all.flat().length),
  };
};

/**
 * Timings for a recording made before pieces were recorded separately, timed
 * as one whole: each word of the spoken text, when it starts, and which words
 * start a sentence. Words the transcriber heard differently (numbers, names)
 * are given times between their neighbours.
 */
export const buildTimings = (text, heard, duration) => {
  const blocks = text.split("\n\n").map(words);
  const all = blocks.flat();
  const sentences = sentenceStarts(blocks);

  const pairs = alignWords(
    all,
    heard.map((h) => h.word),
  );
  const starts = Array.from(pairs, (j) => (j === -1 ? null : heard[j].start));
  // The start and end of the recording are the outer edges.
  fillGaps(starts, all, 0, duration);

  return {
    words: all,
    starts: starts.map((s) => Math.round(s * 100) / 100),
    sentences,
    matched: pairs.filter((j) => j !== -1).length / Math.max(1, all.length),
  };
};

// ---------------------------------------------------------------------------

const readManifest = () => {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  } catch {
    return {};
  }
};

const formatTime = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

const main = async () => {
  if (!dryRun && !process.env.OPENAI_API_KEY) {
    console.error("OPENAI_API_KEY isn't set. Add it to .env, or pass --dry-run.");
    process.exit(1);
  }

  const manifest = readManifest();
  const seen = new Set();
  let totalChars = 0;

  for (const type of TYPES) {
    const dir = path.join(ROOT, "posts", type);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const slug = file.replace(/\.md$/, "");
      const key = `${type}/${slug}`;
      const { data, content } = matter(fs.readFileSync(path.join(dir, file), "utf8"));

      if (data.finished !== true || data.audio === false) continue;
      seen.add(key);
      if (only.length && !only.includes(key)) continue;

      const blocks = extractBlocks(content, data.title ?? slug);
      const text = blocks.map((b) => b.text).join("\n\n");
      const hash = createHash("sha256")
        .update([MODEL, VOICE, INSTRUCTIONS, text].join("\0"))
        .digest("hex")
        .slice(0, 16);
      const out = path.join(AUDIO_DIR, type, `${slug}.mp3`);

      if (dryRun) {
        totalChars += text.length;
        console.log(`\n===== ${key} (${text.length.toLocaleString()} chars) =====\n`);
        console.log(text);
        continue;
      }

      const timingsOut = path.join(AUDIO_DIR, type, `${slug}.json`);
      const hasAudio = manifest[key]?.hash === hash && fs.existsSync(out);
      const hasTimings =
        manifest[key]?.timingsFor === hash && fs.existsSync(timingsOut);

      if (!force && hasAudio && (hasTimings || noTimings)) {
        console.log(`✓ ${key} unchanged`);
        continue;
      }

      let timings;
      let matched;
      if (!force && hasAudio) {
        // Audio from before, which only needs timing: as one whole recording.
        if (noTimings) continue;
        console.log(`… ${key}: timing each word`);
        const audio = fs.readFileSync(out);
        const heard = await transcribe(audio);
        const seconds = mp3Frames(audio).reduce((total, f) => total + f.seconds, 0);
        ({ matched, ...timings } = buildTimings(text, heard, seconds));
      } else {
        const pieces = piecesOf(blocks).length;
        console.log(`… ${key}: ${text.length.toLocaleString()} chars, ${pieces} pieces`);

        let audio;
        ({ audio, timings, matched } = await record(blocks));

        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, audio);

        const duration = mp3Duration(audio);
        manifest[key] = { hash, duration, src: `/audio/${type}/${slug}.mp3` };
        // Saved after every step, so a failure partway keeps what's done.
        fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
        console.log(
          `✓ ${key}: ${formatTime(duration)}, ${(audio.length / 1e6).toFixed(1)} MB`,
        );
        // Recording times each word as it goes, so the timings come free.
        if (noTimings) continue;
      }

      fs.writeFileSync(timingsOut, JSON.stringify(timings));
      manifest[key] = {
        ...manifest[key],
        timings: `/audio/${type}/${slug}.json`,
        timingsFor: hash,
      };
      fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
      console.log(
        `✓ ${key}: ${timings.words.length.toLocaleString()} words timed, ` +
          `${Math.round(matched * 100)}% matched by ear`,
      );
    }
  }

  if (dryRun) {
    console.log(`\n${totalChars.toLocaleString()} characters in total.`);
    return;
  }

  // Drop audio for posts that were deleted, unfinished or opted out.
  if (!only.length) {
    for (const key of Object.keys(manifest)) {
      if (seen.has(key)) continue;
      fs.rmSync(path.join(AUDIO_DIR, `${key}.mp3`), { force: true });
      fs.rmSync(path.join(AUDIO_DIR, `${key}.json`), { force: true });
      delete manifest[key];
      console.log(`✗ ${key} removed`);
    }
  }

  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
};

// Only run when called as a script, so the helpers above can be imported.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
