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
// Eligible cells are ones with a known communication report: `clear` or
// `partial`. Red (`obstructed`) and unmapped / no-report / unknown / outside
// the cone are ineligible. Each stats tick picks the best eligible candidate
// (elevation first, then a clear-cell bonus and a mild range penalty) — no
// hysteresis. Holding last tick's name kept the beam on impossible angles.
//
// If every candidate is ineligible, fall back to the highest remaining and
// mark `throughObstruction` so the beam is dimmed rather than looking sure.

import type { DishObstructionMapJson } from "@core/dishClient";
import type { DishModel } from "../../lib/dishMesh";
import { SERVING_ELEVATION_FLOOR_DEG, type SatelliteSky } from "../../lib/satellites";
import { liveKindAtCell, type DomePointKind } from "../obstruction/obstructionGrid";
import { resolveObstructionFrame, skyDirectionToGrid } from "../obstruction/obstructionFrame";

/** Dome kinds, plus `outside` for a direction past the map's cone. */
export type SkyObstructionKind = DomePointKind | "outside";

export interface ServingPick {
  sky: SatelliteSky;
  /** True when every serviceable candidate sat in an ineligible cell (red or
   *  unmapped / no report). The view still names a bird so the beam has
   *  somewhere to go, but it must not look sure. */
  throughObstruction: boolean;
}

/** Grid cell the serving line of sight punches through on the obstruction dome. */
export interface ServingLosCell {
  row: number;
  col: number;
  kind: SkyObstructionKind;
}

/** A cell the dish can use: a known communication report, not red and not blank. */
export function isServeableKind(kind: SkyObstructionKind): boolean {
  return kind === "clear" || kind === "partial";
}

/**
 * The obstruction-map cell a geographic az/el ray hits — the same cell the
 * dome paints, so picker eligibility and the map never disagree.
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
 * Rank among eligible (clear / partial) candidates. Elevation dominates — a
 * high partial beats a clear bird on the horizon — with a small bonus for a
 * fully clear cell and a mild penalty for range, so two sats at the same
 * height prefer the nearer one.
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

  // A dish-reported name (when one exists) still loses if that sky point has
  // no usable communication report (red, unmapped, or outside the cone).
  if (preferredName) {
    const preferred = aboveFloor.find((sky) => sky.name === preferredName);
    if (preferred && isServeableKind(kindOf(preferred))) {
      return { sky: preferred, throughObstruction: false };
    }
  }

  const eligible = aboveFloor.filter((sky) => isServeableKind(kindOf(sky)));
  if (eligible.length > 0) {
    const sky = bestBy(eligible, (candidate) => score(candidate, kindOf(candidate)));
    return sky ? { sky, throughObstruction: false } : null;
  }

  const fallback = bestBy(aboveFloor, (sky) => sky.elevationDeg);
  return fallback ? { sky: fallback, throughObstruction: true } : null;
}
