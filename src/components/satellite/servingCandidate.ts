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
//
// Once a bird is named, keep it while it can still carry a link. Hopping to a
// slightly higher neighbour every second is not how a terminal behaves.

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

/** Grid cell the serving line of sight punches through on the obstruction dome. */
export interface ServingLosCell {
  row: number;
  col: number;
  kind: SkyObstructionKind;
}

/**
 * Names the picker can hold onto. `preferredName` is a dish-reported id (rare).
 * `currentName` is the last pick — kept while that bird can still carry a link,
 * so a slightly higher neighbour does not steal the beam every second.
 */
export interface ServingHold {
  preferredName?: string | null;
  currentName?: string | null;
}

/** Is this cell one the dish can use? Red (`obstructed`) is not. */
export function isServeableKind(kind: SkyObstructionKind): boolean {
  return kind === "clear" || kind === "partial" || kind === "unmapped";
}

/**
 * The obstruction-map cell a geographic az/el ray hits — the same cell the
 * dome paints, so the white LOS marker and the picker never disagree.
 * Null when there is no map or the ray misses the cone.
 */
export function servingLosCell(
  sky: Pick<SatelliteSky, "azimuthDeg" | "elevationDeg">,
  obstructionMap: DishObstructionMapJson | null,
  dishModel: DishModel,
  boresightAzimuthDeg: number,
): ServingLosCell | null {
  const grid = obstructionMap?.snr;
  if (!grid || grid.length === 0) return null;
  const gridSize = obstructionMap.numRows ?? Math.round(Math.sqrt(grid.length));
  if (gridSize <= 0) return null;
  const maxThetaDeg = obstructionMap.maxThetaDeg ?? 80;
  const radialFraction = (90 - sky.elevationDeg) / maxThetaDeg;
  if (radialFraction > 1) return null;
  const frame = resolveObstructionFrame(obstructionMap.mapReferenceFrame, dishModel);
  const { row, col } = skyDirectionToGrid(
    sky.azimuthDeg,
    Math.max(0, radialFraction),
    gridSize,
    frame,
    boresightAzimuthDeg,
  );
  if (row < 0 || col < 0 || row >= gridSize || col >= gridSize) return null;
  return { row, col, kind: liveKindAtCell(grid, gridSize)(row, col) };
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
  if (!obstructionMap?.snr?.length) return "clear";
  return servingLosCell(sky, obstructionMap, dishModel, boresightAzimuthDeg)?.kind ?? "outside";
}

/**
 * A second beam is only a "what if" — hide it when the tap is the serving sat
 * itself, or when nothing is selected.
 */
export function previewLinkName(
  selectedName: string | null | undefined,
  servingName: string | null | undefined,
): string | null {
  if (!selectedName || selectedName === servingName) return null;
  return selectedName;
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
  hold?: ServingHold | null,
): ServingPick | null {
  const aboveFloor = serviceable(inView);
  if (aboveFloor.length === 0) return null;

  const kindOf = (sky: SatelliteSky) =>
    skyObstructionKind(sky, obstructionMap, dishModel, boresightAzimuthDeg);

  const preferredName = hold?.preferredName;
  const currentName = hold?.currentName;

  // A dish-reported name (when one exists) still loses if that sky point is red.
  if (preferredName) {
    const preferred = aboveFloor.find((sky) => sky.name === preferredName);
    if (preferred && isServeableKind(kindOf(preferred))) {
      return { sky: preferred, throughObstruction: false };
    }
  }

  const clear = aboveFloor.filter((sky) => isServeableKind(kindOf(sky)));

  // Hold the current bird while it can still talk: still in the catalog, still
  // above the service floor, and not sitting in red when a clear path exists.
  // A neighbour that scores a few degrees higher is not a reason to hop — a
  // real terminal would keep the link. Red with a clear alternative is "can
  // no longer communicate", so that does not stick.
  if (currentName) {
    const current = aboveFloor.find((sky) => sky.name === currentName);
    if (current) {
      const currentKind = kindOf(current);
      if (isServeableKind(currentKind)) {
        return { sky: current, throughObstruction: false };
      }
      if (clear.length === 0) {
        return { sky: current, throughObstruction: true };
      }
    }
  }

  if (clear.length > 0) {
    const sky = bestBy(clear, (candidate) => score(candidate, kindOf(candidate)));
    return sky ? { sky, throughObstruction: false } : null;
  }

  const fallback = bestBy(aboveFloor, (sky) => sky.elevationDeg);
  return fallback ? { sky: fallback, throughObstruction: true } : null;
}
