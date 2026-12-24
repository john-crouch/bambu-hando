// ABOUTME: The 3DFP sync page's location map: SpoolEase assigned locations with the 3DFP location each stands for,
// ABOUTME: the 3DFP locations read with the plan to choose from, and the map with one location changed.

import { squashLocation } from "../../../spoolEvidence.js";
import type { LocationMapping } from "../../../spoolLinks.js";
import type { SyncBasis } from "../../../spoolSyncSession.js";

export interface LocationRow {
  spoolease: string;
  /** The 3DFP location it stands for; null when none does. */
  tdfp: string | null;
  how: "mapped" | "same name" | "unmapped";
}

/** The 3DFP locations its spools are at, each once, in order. */
export function tdfpLocations(basis: SyncBasis): string[] {
  const seen = new Map<string, string>();
  for (const spool of basis.tdfp) {
    const location = spool.location?.trim();
    if (location && !seen.has(squashLocation(location)))
      seen.set(squashLocation(location), location);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** Each SpoolEase assigned location once (and each the map names), with the 3DFP location it stands for. */
export function locationRows(basis: SyncBasis): LocationRow[] {
  const names = new Map<string, string>();
  for (const name of [
    ...basis.spoolease.map((spool) => spool.assignedLocation?.trim() ?? ""),
    ...basis.book.locations.map((mapping) => mapping.spoolease),
  ])
    if (name && !names.has(squashLocation(name))) names.set(squashLocation(name), name);
  const onTdfp = new Map(tdfpLocations(basis).map((name) => [squashLocation(name), name]));
  return [...names.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((spoolease): LocationRow => {
      const mapped = basis.book.locations.find(
        (m) => squashLocation(m.spoolease) === squashLocation(spoolease),
      );
      if (mapped) return { spoolease, tdfp: mapped.tdfp, how: "mapped" };
      const same = onTdfp.get(squashLocation(spoolease));
      return same
        ? { spoolease, tdfp: same, how: "same name" }
        : { spoolease, tdfp: null, how: "unmapped" };
    });
}

/** The map with `from` standing for `to` on 3DFP, or for its own name again (null). */
export function mapLocation(
  locations: readonly LocationMapping[],
  from: string,
  to: string | null,
): LocationMapping[] {
  const kept = locations.filter(
    (mapping) => squashLocation(mapping.spoolease) !== squashLocation(from),
  );
  return to === null ? kept : [...kept, { spoolease: from, tdfp: to }];
}
