// ABOUTME: The 3DFP sync page's location map: SpoolEase assigned locations with the 3DFP location each stands for,
// ABOUTME: the 3DFP locations read with the plan to choose from, and the map with one location changed.

import type { LocationMapping } from "../../../spoolLinks.js";
import type { SyncBasis } from "../../../spoolSyncSession.js";

/** Letters and digits only, lowercase: how pairing compares location names. */
const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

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
    if (location && !seen.has(squash(location))) seen.set(squash(location), location);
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
    if (name && !names.has(squash(name))) names.set(squash(name), name);
  const onTdfp = new Map(tdfpLocations(basis).map((name) => [squash(name), name]));
  return [...names.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((spoolease): LocationRow => {
      const mapped = basis.book.locations.find((m) => squash(m.spoolease) === squash(spoolease));
      if (mapped) return { spoolease, tdfp: mapped.tdfp, how: "mapped" };
      const same = onTdfp.get(squash(spoolease));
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
  const kept = locations.filter((mapping) => squash(mapping.spoolease) !== squash(from));
  return to === null ? kept : [...kept, { spoolease: from, tdfp: to }];
}
