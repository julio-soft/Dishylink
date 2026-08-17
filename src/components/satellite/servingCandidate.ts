// Which satellite the live sky view should draw the dish's beam to.
//
// The dish does not name the craft it is talking to. Status has boresight and
// SNR flags, not a NORAD id, so this is an inference from the same orbits and
// obstruction map the view already has — no extra poll (CONTRIBUTING).
//
// Public write-ups of Starlink scheduling (Tanveer et al.; SpaceX on
// beam-switching) agree on the constraints that matter here: a terminal will
// not hold a link through a blocked line of sight when a clear one exists, and
// among usable birds it prefers higher elevation. FRAME_EARTH vs FRAME_UT is
// how the grid is aimed, not a second scoring rule — Feature A already maps
// those frames onto geographic az/el.
//
// The MUST: never prefer a satellite whose sky cell the dome paints red
// (`obstructed`) when a non-red candidate is in view. The previous in-hook
// check used a 5% blockage cutoff and treated a missing/out-of-range cell as
// clear, so a sat sitting on a red patch could still win.

import type { DishObstructionMapJson } from "@core/dishClient";
import type { DishModel } from "../../lib/dishMesh";
import { SERVING_ELEVATION_FLOOR_DEG, type SatelliteSky } from "../../lib/satellites";
import { liveKindAtCell, type DomePointKind } from "../obstruction/obstructionGrid";
import { resolveObstructionFrame, skyDirectionToGrid } from "../obstruction/obstructionFrame";

/** Dome kinds, plus `outside` for a direction past the map's cone. */
export type SkyObstructionKind = DomePointKind | "outside";

export interface ServingPick {
  sky: SatelliteSky;
  /** True when every serviceable candidate sat in a red cell. The view still
   *  names a bird so the beam has somewhere to go, but it must not look sure. */
  throughObstruction: boolean;
}

/** Is this cell one the dish can use? Red (`obstructed`) is not. */
export function isServeableKind(kind: SkyObstructionKind): boolean {
  return kind === "clear" || kind === "partial" || kind === "unmapped";
}

/**
 * Which obstruction-map cell a satellite's az/el falls in, using the same
 * classifier and FRAME_EARTH / FRAME_UT mapping the dome draws with.
 */
export function skyObstructionKind(
  sky: SatelliteSky,
  obstructionMap: DishObstructionMapJson | null,
  dishModel: DishModel,
  boresightAzimuthDeg: number,
): SkyObstructionKind {
  const grid = obstructionMap?.snr;
  if (!grid || grid.length === 0) return "clear";
  const gridSize = obstructionMap.numRows ?? Math.round(Math.sqrt(grid.length));
  if (gridSize <= 0) return "clear";
  const maxThetaDeg = obstructionMap.maxThetaDeg ?? 80;
  const radialFraction = (90 - sky.elevationDeg) / maxThetaDeg;
  if (radialFraction > 1) return "outside";
  const frame = resolveObstructionFrame(obstructionMap.mapReferenceFrame, dishModel);
  const { row, col } = skyDirectionToGrid(
    sky.azimuthDeg,
    Math.max(0, radialFraction),
    gridSize,
    frame,
    boresightAzimuthDeg,
  );
  if (row < 0 || col < 0 || row >= gridSize || col >= gridSize) return "outside";
  return liveKindAtCell(grid, gridSize)(row, col);
}

/**
 * Rank among non-red candidates. Elevation dominates — a high partial beats a
 * clear bird on the horizon — with a small bonus for a fully clear cell and a
 * mild penalty for range, so two sats at the same height prefer the nearer one.
 */
function score(sky: SatelliteSky, kind: SkyObstructionKind): number {
  const kindBonus = kind === "clear" ? 4 : kind === "partial" ? 1 : 0;
  const rangePenalty = Math.min(8, Math.max(0, (sky.rangeKm - 500) / 200));
  return sky.elevationDeg + kindBonus - rangePenalty;
}

function serviceable(inView: SatelliteSky[]): SatelliteSky[] {
  return inView.filter((sky) => sky.elevationDeg >= SERVING_ELEVATION_FLOOR_DEG);
}

function bestBy(
  candidates: SatelliteSky[],
  rank: (sky: SatelliteSky) => number,
): SatelliteSky | null {
  let best: SatelliteSky | null = null;
  let bestRank = -Infinity;
  for (const sky of candidates) {
    const next = rank(sky);
    if (next > bestRank) {
      best = sky;
      bestRank = next;
    }
  }
  return best;
}

export function pickServingCandidate(
  inView: SatelliteSky[],
  obstructionMap: DishObstructionMapJson | null,
  dishModel: DishModel,
  boresightAzimuthDeg: number,
  preferredName?: string | null,
): ServingPick | null {
  const aboveFloor = serviceable(inView);
  if (aboveFloor.length === 0) return null;

  const kindOf = (sky: SatelliteSky) =>
    skyObstructionKind(sky, obstructionMap, dishModel, boresightAzimuthDeg);

  // A dish-reported name (when one exists) still loses if that sky point is red.
  if (preferredName) {
    const preferred = aboveFloor.find((sky) => sky.name === preferredName);
    if (preferred && isServeableKind(kindOf(preferred))) {
      return { sky: preferred, throughObstruction: false };
    }
  }

  const clear = aboveFloor.filter((sky) => isServeableKind(kindOf(sky)));
  if (clear.length > 0) {
    const sky = bestBy(clear, (candidate) => score(candidate, kindOf(candidate)));
    return sky ? { sky, throughObstruction: false } : null;
  }

  const fallback = bestBy(aboveFloor, (sky) => sky.elevationDeg);
  return fallback ? { sky: fallback, throughObstruction: true } : null;
}
