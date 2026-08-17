import { describe, expect, it } from "vitest";
import type { DishObstructionMapJson } from "@core/dishClient";
import type { SatelliteSky } from "../../lib/satellites";
import { skyDirectionToGrid } from "../obstruction/obstructionFrame";
import { isServeableKind, pickServingCandidate, skyObstructionKind } from "./servingCandidate";

const SIZE = 11;
const MAX_THETA = 80;

function sat(name: string, azimuthDeg: number, elevationDeg: number, rangeKm = 600): SatelliteSky {
  return { name, azimuthDeg, elevationDeg, rangeKm };
}

function map(
  fill: number,
  frame: "FRAME_EARTH" | "FRAME_UT" = "FRAME_EARTH",
): DishObstructionMapJson {
  return {
    numRows: SIZE,
    numCols: SIZE,
    snr: Array.from({ length: SIZE * SIZE }, () => fill),
    maxThetaDeg: MAX_THETA,
    mapReferenceFrame: frame,
  };
}

/** Plant a usable-fraction at the cell that holds this az/el. */
function plant(
  obstruction: DishObstructionMapJson,
  azimuthDeg: number,
  elevationDeg: number,
  fractionUsable: number,
  boresightAzimuthDeg = 0,
): void {
  const frame = obstruction.mapReferenceFrame === "FRAME_UT" ? "FRAME_UT" : "FRAME_EARTH";
  const radial = (90 - elevationDeg) / (obstruction.maxThetaDeg ?? MAX_THETA);
  const { row, col } = skyDirectionToGrid(azimuthDeg, radial, SIZE, frame, boresightAzimuthDeg);
  obstruction.snr![row * SIZE + col] = fractionUsable;
}

const CLEAR = 1;
const RED = 0;
const PARTIAL = 0.85;

describe("skyObstructionKind", () => {
  it("reads due-north mid-sky as the top half of an earth-framed map", () => {
    const obstruction = map(CLEAR, "FRAME_EARTH");
    plant(obstruction, 0, 40, RED);
    expect(skyObstructionKind(sat("N", 0, 40), obstruction, "rev4Standard", 0)).toBe("obstructed");
    expect(skyObstructionKind(sat("S", 180, 40), obstruction, "rev4Standard", 0)).toBe("clear");
  });

  it("reads due-north mid-sky as the bottom half of a north-facing UT map", () => {
    const obstruction = map(CLEAR, "FRAME_UT");
    plant(obstruction, 0, 40, RED, 0);
    expect(skyObstructionKind(sat("N", 0, 40), obstruction, "mini1", 0)).toBe("obstructed");
    // Same snr array read as earth-north: the red cell is on the bottom rim, so
    // geographic north misses it. The two frames must not agree.
    const asEarth = { ...obstruction, mapReferenceFrame: "FRAME_EARTH" as const };
    expect(skyObstructionKind(sat("N", 0, 40), asEarth, "rev4Standard", 0)).toBe("clear");
  });

  it("rotates a UT map with the boresight, so east-facing puts north on the side", () => {
    const obstruction = map(CLEAR, "FRAME_UT");
    plant(obstruction, 0, 40, RED, 90);
    expect(skyObstructionKind(sat("N", 0, 40), obstruction, "mini1", 90)).toBe("obstructed");
    expect(skyObstructionKind(sat("E", 90, 40), obstruction, "mini1", 90)).toBe("clear");
  });

  it("treats a direction past the map cone as outside, not clear", () => {
    const obstruction = map(CLEAR);
    expect(skyObstructionKind(sat("low", 0, 5), obstruction, "rev4Standard", 0)).toBe("outside");
  });
});

describe("pickServingCandidate", () => {
  it("does not pick a satellite in a red cell when a clear one is in view", () => {
    const obstruction = map(CLEAR);
    const blocked = sat("STARLINK-RED", 0, 70);
    const open = sat("STARLINK-CLEAR", 180, 45);
    plant(obstruction, blocked.azimuthDeg, blocked.elevationDeg, RED);
    const pick = pickServingCandidate([blocked, open], obstruction, "rev4Standard", 0);
    expect(pick?.sky.name).toBe("STARLINK-CLEAR");
    expect(pick?.throughObstruction).toBe(false);
  });

  it("rejects a preferred (dish-reported) name that sits in red", () => {
    const obstruction = map(CLEAR);
    const blocked = sat("STARLINK-REPORTED", 0, 75);
    const open = sat("STARLINK-OPEN", 90, 40);
    plant(obstruction, blocked.azimuthDeg, blocked.elevationDeg, RED);
    const pick = pickServingCandidate(
      [blocked, open],
      obstruction,
      "rev4Standard",
      0,
      blocked.name,
    );
    expect(pick?.sky.name).toBe("STARLINK-OPEN");
    expect(pick?.throughObstruction).toBe(false);
  });

  it("keeps a preferred name when that sky cell is clear", () => {
    const obstruction = map(CLEAR);
    const preferred = sat("STARLINK-REPORTED", 90, 40);
    const higher = sat("STARLINK-HIGH", 0, 80);
    const pick = pickServingCandidate(
      [higher, preferred],
      obstruction,
      "rev4Standard",
      0,
      preferred.name,
    );
    expect(pick?.sky.name).toBe("STARLINK-REPORTED");
  });

  it("prefers the higher clear satellite over a low clear one", () => {
    const obstruction = map(CLEAR);
    const high = sat("HIGH", 10, 70);
    const low = sat("LOW", 200, 30);
    const pick = pickServingCandidate([low, high], obstruction, "rev4Standard", 0);
    expect(pick?.sky.name).toBe("HIGH");
  });

  it("still allows a partial (not red) cell", () => {
    const obstruction = map(RED);
    const partial = sat("PARTIAL", 0, 55);
    plant(obstruction, partial.azimuthDeg, partial.elevationDeg, PARTIAL);
    const pick = pickServingCandidate([partial], obstruction, "rev4Standard", 0);
    expect(pick?.sky.name).toBe("PARTIAL");
    expect(pick?.throughObstruction).toBe(false);
    expect(isServeableKind("partial")).toBe(true);
    expect(isServeableKind("obstructed")).toBe(false);
  });

  it("falls back to the highest remaining sat when every candidate is red", () => {
    const obstruction = map(RED);
    const high = sat("HIGH-RED", 0, 72);
    const low = sat("LOW-RED", 180, 35);
    const pick = pickServingCandidate([low, high], obstruction, "rev4Standard", 0);
    expect(pick?.sky.name).toBe("HIGH-RED");
    expect(pick?.throughObstruction).toBe(true);
  });

  it("maps FRAME_UT independently of FRAME_EARTH when choosing", () => {
    // North is red only on the UT grid (bottom half). An earth-framed read of
    // the same snr array would paint that red cell in the south.
    const obstruction = map(CLEAR, "FRAME_UT");
    const north = sat("NORTH", 0, 50);
    const south = sat("SOUTH", 180, 40);
    plant(obstruction, north.azimuthDeg, north.elevationDeg, RED, 0);
    const pick = pickServingCandidate([north, south], obstruction, "mini1", 0);
    expect(pick?.sky.name).toBe("SOUTH");
  });

  it("returns null when nothing is above the service elevation floor", () => {
    const pick = pickServingCandidate([sat("LOW", 0, 20)], map(CLEAR), "rev4Standard", 0);
    expect(pick).toBeNull();
  });

  it("picks the highest sat when there is no obstruction map yet", () => {
    const high = sat("HIGH", 0, 70);
    const low = sat("LOW", 90, 40);
    const pick = pickServingCandidate([low, high], null, "rev4Standard", 0);
    expect(pick?.sky.name).toBe("HIGH");
    expect(pick?.throughObstruction).toBe(false);
  });
});
