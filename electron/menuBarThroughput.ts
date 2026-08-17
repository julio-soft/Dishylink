// Formatting for the two throughput readouts — the macOS menu-bar tray icon and
// the Windows floating widget — kept apart from main.ts so it can be tested without
// pulling in Electron. Pure functions, no app state. (The Windows widget's window —
// its placement, dragging, and remembered position — lives in throughputWidget.ts.)
//
// macOS: Tray.setTitle() is a single line, and a padded "↓39Kb/s ↑159Kb/s" ate the
// menu bar. The tray image is a two-line template bitmap instead (download over
// upload), scaled to the menu-bar height and the display's scale factor.

import { crc32, deflateSync } from "node:zlib";

/**
 * Compact bitrate for the narrow menu bar: "1.2Mb/s", "340Kb/s", "2.0Gb/s".
 *
 * The thresholds are the SI boundaries the dashboard's formatter uses too
 * (src/lib/format.ts: K below 1e6, M below 1e9, G above); the unit is spelled out
 * as "b/s" so the menu bar reads as a rate on its own, where the dashboard's tile
 * has a "Download"/"Upload" label beside it (there it renders "1.2 Mbps"). Input
 * is bits per second — the same unit the dish reports and the dashboard renders.
 */
export function formatMenuBarRate(bitsPerSecond: number): string {
  if (bitsPerSecond >= 1e9) return `${(bitsPerSecond / 1e9).toFixed(1)}Gb/s`;
  if (bitsPerSecond >= 1e6) return `${(bitsPerSecond / 1e6).toFixed(1)}Mb/s`;
  return `${Math.round(bitsPerSecond / 1e3)}Kb/s`;
}

/**
 * The same rate with a space before the unit — "1.2 Mb/s" — for a readout with
 * width to spare. formatMenuBarRate is the packed spelling for a width-constrained
 * surface; this loosens it, so both share one set of thresholds and one unit.
 */
export function formatSpacedRate(bitsPerSecond: number): string {
  return formatMenuBarRate(bitsPerSecond).replace(/(?=[KMG]b\/s$)/, " ");
}

/** Download over upload, each with its arrow. What the macOS tray image paints. */
export function menuBarThroughputLines(
  downBps: number,
  upBps: number,
): { down: string; up: string } {
  return { down: `↓${formatMenuBarRate(downBps)}`, up: `↑${formatMenuBarRate(upBps)}` };
}

/** Typical macOS menu-bar content height in logical points. */
export const MENU_BAR_LOGICAL_HEIGHT = 22;

// 5×7 glyphs: the character set formatMenuBarRate can emit, plus the arrows.
const FONT_W = 5;
const FONT_H = 7;
const LETTER_GAP = 1;
// Longest compact rate (arrow included): ↓ + "1000.0Mb/s". The tray canvas is
// this wide so the icon doesn't jump as the numbers swing through K/M/G.
const WIDEST_LINE = `↓${formatMenuBarRate(999_999_999)}`;

const GLYPHS: Record<string, readonly number[]> = {
  "0": [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  "3": [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110],
  ".": [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
  b: [0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  "/": [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  s: [0b00000, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110, 0b00000],
  "↓": [0b00100, 0b00100, 0b11111, 0b01110, 0b00100, 0b00100, 0b00000],
  "↑": [0b00100, 0b01110, 0b11111, 0b00100, 0b00100, 0b00100, 0b00000],
};

export interface MenuBarThroughputIconLayout {
  /** Copied from the display so nativeImage reports the right logical size. */
  scaleFactor: number;
  /** Device-pixel canvas. Height matches the menu bar; width is the widest line. */
  width: number;
  height: number;
  /** Nearest-neighbor scale of the 5×7 glyphs. */
  glyphScale: number;
  /** Glyph height in logical points — about 9–11 on a retina 22pt bar. */
  fontLogical: number;
}

/**
 * Size the two-line tray image for a display. `scaleFactor` is the retina
 * multiplier (1, 2, 3); `menuBarHeightLogical` is the bar's point height
 * (typically 22). Glyphs grow with both so two lines fill the bar without
 * overflowing it — they do not grow with the screen's pixel width, which would
 * make a 5K iMac's readout huge.
 */
export function menuBarThroughputIconLayout(
  scaleFactor: number,
  menuBarHeightLogical = MENU_BAR_LOGICAL_HEIGHT,
): MenuBarThroughputIconLayout {
  const scale = Math.max(1, scaleFactor);
  const barH = Math.max(MENU_BAR_LOGICAL_HEIGHT, menuBarHeightLogical);
  const height = Math.max(1, Math.round(barH * scale));
  // One pixel-ish gap between the lines; remaining space is vertical centering.
  const gap = Math.max(1, Math.round(scale));
  const glyphScale = Math.max(1, Math.floor((height - gap) / (2 * FONT_H)));
  const advance = (FONT_W + LETTER_GAP) * glyphScale;
  const padX = glyphScale;
  const linePx = WIDEST_LINE.length * advance - LETTER_GAP * glyphScale;
  // Snap to a whole logical point so nativeImage's size isn't a half-pixel.
  const width = Math.round(Math.ceil((linePx + 2 * padX) / scale) * scale);
  return {
    scaleFactor: scale,
    width,
    height,
    glyphScale,
    fontLogical: (FONT_H * glyphScale) / scale,
  };
}

function measureLine(text: string, glyphScale: number): number {
  if (text.length === 0) return 0;
  return text.length * (FONT_W + LETTER_GAP) * glyphScale - LETTER_GAP * glyphScale;
}

function fillRect(
  pixels: Uint8Array,
  imgW: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  for (let dy = 0; dy < h; dy++) {
    const row = (y + dy) * imgW * 4;
    for (let dx = 0; dx < w; dx++) {
      const i = row + (x + dx) * 4;
      pixels[i] = 0;
      pixels[i + 1] = 0;
      pixels[i + 2] = 0;
      pixels[i + 3] = 255;
    }
  }
}

function blitGlyph(
  pixels: Uint8Array,
  imgW: number,
  originX: number,
  originY: number,
  rows: readonly number[],
  glyphScale: number,
): void {
  for (let row = 0; row < FONT_H; row++) {
    const bits = rows[row];
    for (let col = 0; col < FONT_W; col++) {
      if ((bits & (1 << (FONT_W - 1 - col))) === 0) continue;
      fillRect(
        pixels,
        imgW,
        originX + col * glyphScale,
        originY + row * glyphScale,
        glyphScale,
        glyphScale,
      );
    }
  }
}

function drawLine(
  pixels: Uint8Array,
  imgW: number,
  text: string,
  x: number,
  y: number,
  glyphScale: number,
): void {
  let cursor = x;
  const step = (FONT_W + LETTER_GAP) * glyphScale;
  for (const ch of text) {
    const glyph = GLYPHS[ch];
    if (glyph !== undefined) blitGlyph(pixels, imgW, cursor, y, glyph, glyphScale);
    cursor += step;
  }
}

/**
 * Black-on-transparent RGBA covering the two-line readout. macOS treats this as
 * a template image, so the ink follows the menu bar's light/dark appearance.
 */
export function renderMenuBarThroughputRgba(
  downBps: number,
  upBps: number,
  layout: MenuBarThroughputIconLayout,
): Uint8Array {
  const { width, height, glyphScale } = layout;
  const pixels = new Uint8Array(width * height * 4);
  const lines = menuBarThroughputLines(downBps, upBps);
  const gap = Math.max(1, Math.round(layout.scaleFactor));
  const contentHeight = 2 * FONT_H * glyphScale + gap;
  const originY = Math.max(0, Math.floor((height - contentHeight) / 2));
  const padX = glyphScale;
  const maxText = measureLine(WIDEST_LINE, glyphScale);
  const yDown = originY;
  const yUp = originY + FONT_H * glyphScale + gap;
  // Right-align each line in the fixed-width canvas so the units sit in a
  // column as the digit count changes, and the tray's right edge doesn't jump.
  drawLine(
    pixels,
    width,
    lines.down,
    padX + maxText - measureLine(lines.down, glyphScale),
    yDown,
    glyphScale,
  );
  drawLine(
    pixels,
    width,
    lines.up,
    padX + maxText - measureLine(lines.up, glyphScale),
    yUp,
    glyphScale,
  );
  return pixels;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const payload = Buffer.concat([typeBuf, Buffer.from(data)]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(payload) >>> 0, 0);
  return Buffer.concat([header, payload, crcBuf]);
}

/** PNG-encode an RGBA buffer. nativeImage.createFromBuffer reads this. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0;
    raw.set(rgba.subarray(y * stride, y * stride + stride), dst + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array()),
  ]);
}

/** The PNG the macOS tray sets as its image, sized for `layout`. */
export function renderMenuBarThroughputPng(
  downBps: number,
  upBps: number,
  layout: MenuBarThroughputIconLayout,
): Buffer {
  return encodeRgbaPng(
    layout.width,
    layout.height,
    renderMenuBarThroughputRgba(downBps, upBps, layout),
  );
}
