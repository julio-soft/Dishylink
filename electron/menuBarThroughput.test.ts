import { describe, expect, it } from "vitest";
import {
  encodeRgbaPng,
  formatMenuBarRate,
  formatSpacedRate,
  menuBarThroughputIconLayout,
  menuBarThroughputLines,
  renderMenuBarThroughputPng,
  renderMenuBarThroughputRgba,
  MENU_BAR_LOGICAL_HEIGHT,
} from "./menuBarThroughput";

function inkBox(
  pixels: Uint8Array,
  width: number,
  y0: number,
  y1: number,
): { minX: number; maxX: number; count: number } {
  let minX = width;
  let maxX = -1;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] === 0) continue;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  return { minX, maxX, count };
}

describe("formatMenuBarRate", () => {
  it("shows Kb/s below 1 Mbps, rounded to whole K", () => {
    expect(formatMenuBarRate(0)).toBe("0Kb/s");
    expect(formatMenuBarRate(340_000)).toBe("340Kb/s");
    // A quiet link rounds down to 0Kb/s rather than showing a bare number.
    expect(formatMenuBarRate(400)).toBe("0Kb/s");
    expect(formatMenuBarRate(49_400)).toBe("49Kb/s");
  });

  it("switches to Mb/s at exactly 1e6, one decimal", () => {
    // Boundary: 999_999 is still sub-Mbps, 1_000_000 is the first M.
    expect(formatMenuBarRate(999_999)).toBe("1000Kb/s");
    expect(formatMenuBarRate(1_000_000)).toBe("1.0Mb/s");
    expect(formatMenuBarRate(1_200_000)).toBe("1.2Mb/s");
    expect(formatMenuBarRate(23_500_000)).toBe("23.5Mb/s");
  });

  it("switches to Gb/s at exactly 1e9, one decimal", () => {
    expect(formatMenuBarRate(999_999_999)).toBe("1000.0Mb/s");
    expect(formatMenuBarRate(1_000_000_000)).toBe("1.0Gb/s");
    expect(formatMenuBarRate(2_400_000_000)).toBe("2.4Gb/s");
  });
});

describe("formatSpacedRate", () => {
  it("adds a single space before the unit at every scale", () => {
    expect(formatSpacedRate(0)).toBe("0 Kb/s");
    expect(formatSpacedRate(340_000)).toBe("340 Kb/s");
    expect(formatSpacedRate(1_200_000)).toBe("1.2 Mb/s");
    expect(formatSpacedRate(2_400_000_000)).toBe("2.4 Gb/s");
    // The sub-Mbps ceiling still reads in K, spaced.
    expect(formatSpacedRate(999_999)).toBe("1000 Kb/s");
  });
});

describe("menuBarThroughputLines", () => {
  it("stacks download above upload, each with its arrow", () => {
    expect(menuBarThroughputLines(39_000, 159_000)).toEqual({
      down: "↓39Kb/s",
      up: "↑159Kb/s",
    });
    expect(menuBarThroughputLines(1_200_000, 340_000)).toEqual({
      down: "↓1.2Mb/s",
      up: "↑340Kb/s",
    });
  });
});

describe("menuBarThroughputIconLayout", () => {
  it("fills a 22pt menu bar with two ~9–11pt lines on retina", () => {
    const retina = menuBarThroughputIconLayout(2, MENU_BAR_LOGICAL_HEIGHT);
    expect(retina.height).toBe(44);
    expect(retina.scaleFactor).toBe(2);
    expect(retina.fontLogical).toBeGreaterThanOrEqual(9);
    expect(retina.fontLogical).toBeLessThanOrEqual(11);
    expect(Number.isInteger(retina.width / retina.scaleFactor)).toBe(true);
    // Two glyph rows plus a gap fit in the pixel canvas.
    expect(2 * 7 * retina.glyphScale).toBeLessThanOrEqual(retina.height);
  });

  it("grows the pixel canvas with scale factor, not with screen width", () => {
    const oneX = menuBarThroughputIconLayout(1, 22);
    const twoX = menuBarThroughputIconLayout(2, 22);
    const threeX = menuBarThroughputIconLayout(3, 22);
    expect(oneX.height).toBe(22);
    expect(twoX.height).toBe(44);
    expect(threeX.height).toBe(66);
    expect(twoX.glyphScale).toBeGreaterThan(oneX.glyphScale);
  });

  it("uses a taller canvas when the menu bar itself is taller", () => {
    const compact = menuBarThroughputIconLayout(2, 22);
    const roomy = menuBarThroughputIconLayout(2, 38);
    expect(roomy.height).toBeGreaterThan(compact.height);
    expect(roomy.height).toBe(76);
  });
});

describe("renderMenuBarThroughputRgba", () => {
  it("paints download in the top half and upload in the bottom half", () => {
    const layout = menuBarThroughputIconLayout(2, 22);
    const pixels = renderMenuBarThroughputRgba(1_200_000, 340_000, layout);
    const mid = Math.floor(layout.height / 2);
    const top = inkBox(pixels, layout.width, 0, mid);
    const bottom = inkBox(pixels, layout.width, mid, layout.height);
    expect(top.count).toBeGreaterThan(0);
    expect(bottom.count).toBeGreaterThan(0);
  });

  it("keeps a stable width so the tray doesn't jump as rates change", () => {
    const layout = menuBarThroughputIconLayout(2, 22);
    const quiet = renderMenuBarThroughputRgba(0, 0, layout);
    const busy = renderMenuBarThroughputRgba(999_999_999, 999_999_999, layout);
    expect(quiet.length).toBe(busy.length);
    expect(quiet.length).toBe(layout.width * layout.height * 4);
  });

  it("right-aligns a short rate so its digits sit with the wide case", () => {
    const layout = menuBarThroughputIconLayout(2, 22);
    const short = inkBox(
      renderMenuBarThroughputRgba(0, 0, layout),
      layout.width,
      0,
      Math.floor(layout.height / 2),
    );
    const wide = inkBox(
      renderMenuBarThroughputRgba(999_999_999, 0, layout),
      layout.width,
      0,
      Math.floor(layout.height / 2),
    );
    expect(short.maxX).toBe(wide.maxX);
    expect(short.minX).toBeGreaterThan(wide.minX);
  });
});

describe("renderMenuBarThroughputPng", () => {
  it("writes a PNG whose IHDR matches the layout canvas", () => {
    const layout = menuBarThroughputIconLayout(2, 22);
    const png = renderMenuBarThroughputPng(39_000, 159_000, layout);
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.readUInt32BE(16)).toBe(layout.width);
    expect(png.readUInt32BE(20)).toBe(layout.height);
    // Round-trip through the encoder used for a tiny buffer, so a layout-sized
    // PNG isn't the only thing that has to parse.
    const tiny = encodeRgbaPng(1, 1, Uint8Array.from([0, 0, 0, 255]));
    expect(tiny.readUInt32BE(16)).toBe(1);
    expect(tiny.readUInt32BE(20)).toBe(1);
  });
});
