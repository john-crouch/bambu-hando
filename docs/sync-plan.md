# Spool sync plan

How [sync-scenarios.md](sync-scenarios.md) gets built. Scenario IDs (A1, B5, ...) refer to that file.
Every phase is test first (a failing planner or command test for each scenario it covers, then the code),
keeps `npm test` pristine, and ends in its own commit. Unit tests drive `planSync` with records like the
2026-12-05 probe; integration tests run `3dfp sync` against `test/spooleaseServer.ts` and
`test/filamentProfilesServer.ts`; e2e tests run the built binary (`test/spoolSync.e2e.test.ts`, and
`test/tui.e2e.test.ts` for the TUI phases).

## Phase 1: link book version 2

Storage only: nothing the planner decides changes yet, except that links record more.

- `spoolLinks.ts`: the version 2 book (spool links with fingerprints, filament links, brand aliases,
  answers, location map), migration from version 1 on read, the unreadable-file set-aside kept.
- A lock around plan and apply (`configDir()/3dfp-sync.lock`, holder's pid; a dead holder's lock is
  taken over) (E6).
- `spoolSync.ts` / `tdfpImport.ts`: links and imports record fingerprints and filament links (A1, A7).
- Tests: v1 fixture → v2 with nothing lost; round trip; a damaged entry dropped alone; lock held,
  released, taken over from a dead pid.

## Phase 2: the planner keeps what it knows

The four wrong results of the probe become right, and remembered answers start to count.

- Deleted on 3DFP is never re-added (C4); deleted in SpoolEase sets 0 g when used up, else asks (C3).
- Filament links decide adds before names (A6); the variant guard (B5); brand aliases (B6).
- Fingerprint checks: silent updates for merges and fitting corrections, else a question (C5, C7, B7).
- The split answers for uneven counts (B3, B4) and the duplicate answer (B8).
- Filament links that disagree with what a linked pair now shows: Phase 1 keeps the first link per code, so the
  planner flags the disagreement (C5) and its answer replaces or keeps the link.
- The TUI import re-checks its reviewed spools under the lock before applying: a sync run between review and
  apply may have linked one.
- New row kinds for the questions, each with its answers; `SyncChoices` grows to carry them.
- `spoolSyncCommand.ts`: flags for the answers (`--distinct <id>=<code>`, `--local <id>`,
  `--same <id>=<filament>`, `--duplicate <id>=<id|code>`, `--used-up <id>`, `--restore <id>`,
  `--keep <id>`, `--replace <id>`, `--forget <id>`), `--note` with `--add`, `--only <id>` (A5), and a
  report line per question naming its flags.
- Tests: the Overture case (old and new formula, one linked and none linked), the probe's four cases,
  each answer remembered and suppressing its question on the next run, each answer falling away when
  its subject changes, `--only` touching nothing else.

### Phase 2 as built

- Answer keys name their subject: `spool:<id>@<added_time>` (one SpoolEase record), `tdfp:<code>`,
  `code:<csv>`, `code:<csv>|filament:<id>` (distinct), `<copy>|<kept>` (duplicate). Spool and 3DFP keys
  fall away when their record goes, `used-up` also once 3DFP shows filament on the spool again;
  `local-only` for a code reopens when a catalog filament it didn't see then fits (`seen`).
- The fingerprint keeps the label weight too, for C3's "under 5% of the label weight".
- `--restore <id>` also answers C3: the link goes and the 3DFP spool is offered for `3dfp import`
  (import refuses a linked spool, so the link can't wait for it).
- `--duplicate <copy>=<kept>` takes two SpoolEase ids or two 3DFP codes, the copy being the record
  to delete by hand (one physical spool is never "duplicated" across the two sides: that's a link).
- `--note <id>=<text>`, so several adds in one run each get their own; it also goes with `--replace`.
- `--keep <id>` answers both C3 (keep 3DFP's spool apart) and C5 (keep the link): a spool has one
  question at a time.
- B3/B4 need no answer of their own: one `--link` leaves the rest to be added or imported, and the
  question says so. The probe's fourth case (identical spools on both sides, B2) stays ambiguous
  until Phase 3's evidence and "pair them any way".

## Phase 3: pairing evidence

- The evidence chain for N:N (B2): location, weight margin, `added_time` vs purchase date; "pair them
  any way" as an answer.
- Tags for what's still unresolved (A2): per-spool reads only for candidates that could have a tag,
  counted in the plan's calls and stopped by the quota like any other call.
- Tests: pairs separated by each kind of evidence, pairs too close to call, a used-up quota leaving
  them asked rather than guessed.

### Phase 3 as built

- `spoolEvidence.ts` pairs spools of one filament: the only fit either way, else the strongest evidence that
  picks each side for the other (tag, assigned location through the location map or the same name, weight
  by more than `WEIGHT_MARGIN_G`, the added day and purchase day by at least `DATE_MARGIN_DAYS` = 2, a day
  either way being a time zone's), repeated until nothing more pairs. A value unknown on either side never
  decides. `external_id` stays first, as the "recorded" pass before matching.
- Uneven counts take the same evidence: the spool it picks is linked, and the rest are added or offered
  for import, as one `--link` does.
- `SpoolRecord.assignedLocation` came forward from Phase 4: location evidence needs where a spool belongs,
  never where it is now.
- Tags known to differ rule a pair out before any evidence, so weight, location or date never pair (and
  then overwrite the tag of) a 3DFP spool carrying another tag. A spool with a tag and a choice to make
  names its candidates whose 3DFP tag is unknown (`plan.tagReads`), even when weaker evidence paired it;
  the command reads them (at most `MAX_TAG_READS` = 25 a run, dry runs included, since the plan shown
  depends on them), keeps each until its spool's `updated_at` changes (only spools the account still has),
  and plans again. The quota, a rejected key, lapsed access or no answer stops the reads and leaves the
  spools asked; a cache that can't be written is a warning. `spool_properties.bambu_tag_uid` equal to a
  SpoolEase tag counts as a match without a call (inferred); unequal, it counts for nothing.
- A pair made because others took the rest is shown as such ("the only one left"), never as a plain
  name match.
- `--pair-any <id>` pairs the spool's whole group (the spools linked through 3DFP spools they both fit)
  any way, the closest weights first. Nothing is remembered: the links are the answer. It's heard for
  every spool of a group, and for one the evidence (tags read in the same run, say) paired after all.
- The asked row shows the evidence: each side's grams, location and dates.

## Phase 4: location and notes

- `SpoolRecord` keeps assigned and actual locations apart (today `location` merges them).
- The location map: SpoolEase assigned location → 3DFP saved location, pushed in the linked row's update;
  unmapped locations reported. `3dfp sync --map-location "<spoolease>=<3dfp>"`.
- Notes on add from the SpoolEase note, plus `--note` (D).
- Tests: mapped, unmapped and cleared locations; the actual location never sent; notes only on `POST`.

## Phase 5: TUI

Follows the `tui-ux` skill.

- A 3DFP sync page: the plan's rows, the questions with their answers on each row, the evidence shown
  for pairing questions, the calls it costs, then apply.
- The Add tab's Run summary: "Push to 3DFP now" (the planner run on the spools just created) (A5).
- An empty suggestion offers one online search (A3, E5).
- Settings: the location map.
- Tests: update tests with `press()`, render tests at 80x24 and 120x36, a PTY e2e run through a variant
  question.

### Phase 5 as built

- The sync page is a page of the Spools tab (Console · 3DFP sync, ←/→), not a tab of its own: it pairs the
  console's spools. Opening it, or `r`, reads both sides (`spoolSyncSession.ts`, shared with `3dfp sync`:
  the hour-cached list, the tag reads the plan needs) and plans; questions come first, then changes, then
  the rest, with the highlighted row's detail (both sides, the evidence, the answer).
- `enter` on a question opens its answers (`syncRows.ts` `answerOptions`); an add takes a note. Answers are
  kept per SpoolEase spool and planned again locally (catalog only, no call); an answer the planner
  refuses after a read is dropped and said so.
- `a` confirms with the console, the counts, the questions left, the calls and the quota, then applies
  under the sync lock after reading both sides again: a plan that changed meanwhile is shown instead of
  applied (`planSignature`).
  Answers that change nothing on 3DFP (C5's "the link is right") are applied too, as a save of the link
  book with no call. While it applies, nothing answers, plans or reads again.
- Answers are kept per question (`answerSlot`): a SpoolEase ID reused after its spool was deleted has the
  deleted spool's question and the new spool's, each answered apart. Row keys stay unique for the same
  reason (`rowKeys`). `r` marks the cached 3DFP list stale first, so it reads 3DFP's changes (one call);
  opening the page uses the hour's cache.
- An empty suggestion offers "Search 3DFP online" once per spool (one call, kept in the catalog), then
  plans again.
- Add's Done: `p` opens the sync page on the new spools alone (`app/switchTab` focus `3dfp:<ids>`); esc
  there plans every spool again.
- The location map is edited on the sync page (`m`), not in Settings: the page has both sides' locations
  read already, so offering 3DFP's costs no call. Saved to the link book under the sync lock, then the plan
  is made again.
- A PTY e2e runs a variant question through to an add on 3DFP.

## Phase 6: preset to spool

- Check tab: presets with no spool, and "Create spool from this preset" into the Add flow at Weights
  (A10).
- Tests: the check's new section, the action's model, an e2e creating one spool.

## Phase 7: calibration changes

- A changed `spool_properties` on a linked spool is noticed from the list; asking spends the one profile
  call and rewrites the presets through the import's path (D).
- Tests: unchanged properties cost nothing, a change asks, an answer writes the presets.

## Order and parallel work

Phases 1 → 2 → 3 → 4 touch the same files (`spoolSync.ts`, `spoolLinks.ts`, `spoolSyncCommand.ts`)
and go in order. Phase 6 touches none of them and can run in parallel through `/fanout` at any time.
Phase 5 needs 2 (its rows) and gains pages as 3 and 4 land. Phase 7 needs 1. Before asking Max to
push: the `verifier` agent with these two docs as the spec, `/code-review` and `/security-review`.
