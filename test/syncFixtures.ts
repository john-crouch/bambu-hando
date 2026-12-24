// ABOUTME: Records shared by the spool sync planner's tests: SpoolEase and 3DFP spools, catalog filaments and links.
// ABOUTME: Each builder takes overrides; together the defaults describe one Sunlu PETG spool on both sides.

import type { TdfpFilament, TdfpSpool } from "../src/filamentProfiles.js";
import type { SpoolRecord } from "../src/spoolease.js";
import {
  type FilamentLink,
  NO_FINGERPRINT,
  type SpoolFingerprint,
  type SpoolLink,
} from "../src/spoolLinks.js";
import type { SyncRow } from "../src/spoolSync.js";

export const NOW = new Date("2026-11-15T13:00:00Z");

/** A SpoolEase spool; currentWeight includes the 189 g core, so 753 means 564 g left. */
export function sePool(overrides: Partial<SpoolRecord> = {}): SpoolRecord {
  return {
    id: "1",
    tagId: "04A1B2C3D4E5F6",
    material: "PETG",
    subtype: "",
    colorName: "2.0 Vivid Yellow",
    colorCodes: ["FFD700FF"],
    note: "",
    brand: "Sunlu",
    labelWeight: 1000,
    coreWeight: 189,
    fullWeight: null,
    currentWeight: 753,
    consumedSinceWeighed: 0,
    slicerFilament: "P4840583",
    addedTime: null,
    location: "",
    ...overrides,
  };
}

export function tdSpool(overrides: Partial<TdfpSpool> = {}): TdfpSpool {
  return {
    shortCode: "ABC123",
    filamentId: 101,
    brand: "SUNLU",
    material: "PETG",
    materialType: "2.0",
    color: "Vivid Yellow",
    rgb: "#FFD700",
    remainingGrams: 1000,
    location: "Shelf",
    notes: null,
    updatedAt: "2026-11-01T10:00:00.000Z",
    url: "https://spooldb.com/s/ABC123",
    ...overrides,
  };
}

export function filament(overrides: Partial<TdfpFilament> = {}): TdfpFilament {
  return {
    id: 101,
    brandKey: "sunlu",
    brandName: "SUNLU",
    materialKey: "petg",
    material: "PETG",
    materialTypeKey: "2-0",
    materialType: "2.0",
    color: "Vivid Yellow",
    rgb: "#FFD700",
    tdValue: null,
    discontinued: false,
    url: "",
    ...overrides,
  };
}

export const link = (overrides: Partial<SpoolLink> = {}): SpoolLink => ({
  spoolease: "1",
  tdfp: "ABC123",
  agreed: { spoolease: 600, tdfp: 600 },
  tag: "04A1B2C3D4E5F6",
  linkedAt: "2026-11-01T10:00:00.000Z",
  fingerprint: NO_FINGERPRINT,
  ...overrides,
});

/** The fingerprint sePool and tdSpool leave once their weights agree at 564 g. */
export const print = (overrides: Partial<SpoolFingerprint> = {}): SpoolFingerprint => ({
  slicerFilament: "P4840583",
  addedTime: null,
  filamentId: 101,
  spooleaseGrams: 564,
  tdfpGrams: 564,
  labelGrams: 1000,
  ...overrides,
});

export const filamentLink = (overrides: Partial<FilamentLink> = {}): FilamentLink => ({
  code: "P4840583",
  filamentId: 101,
  how: "linked",
  at: NOW.toISOString(),
  ...overrides,
});

export const kinds = (rows: SyncRow[]) => rows.map((row) => row.kind);
