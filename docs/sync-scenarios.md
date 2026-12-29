# Spool sync scenarios and decisions

Every way a spool can come to exist, be matched, change and go away across BambuStudio, SpoolEase and
3DFilamentProfiles (3DFP), with what bambu-hando does about each. The plan that builds it is
[sync-plan.md](sync-plan.md); the API facts it leans on are in [assumptions.md](assumptions.md).

## Two questions, six records

Sync answers two different questions, and most past trouble came from treating them as one:

- **Same filament?** Is SpoolEase's custom filament (its CSV code, `slicer_filament`) the same product as a
  3DFP catalog filament? Formula changes, product lines and brand spellings live here.
- **Same physical spool?** Given the same filament, which SpoolEase spool is which 3DFP spool? Weights,
  tags, purchase and drying dates, calibration and location live here.

The records involved: the BambuStudio preset (`filament_id`), SpoolEase's custom-filaments CSV row (code),
the SpoolEase spool, the 3DFP catalog filament, the 3DFP spool, and bambu-hando's link book.

## API facts that constrain every decision

- 3DFP `PATCH /my/spools` sets `remaining_grams` (0 included), `location` (a saved location's name only),
  `bambu_tag_id`, `bambu_spool_id` and `external_id`. It can't change a spool's `filament_id` or its notes;
  notes go in only with `POST`. The documented API deletes nothing. The change feed (`updated_since`)
  reports `deleted` short codes.
- 3DFP's API creates spools of catalog filaments only: a filament missing from the catalog can't be made.
- The spool list has no `bambu_tag_id`; only `GET /my/spools/{short_code}` has it (one call each).
- SpoolEase's edit (`edit_spool_from_web`) takes every field from the request and drops pressure advance
  when `k_info` is left out, and never changes weights. So bambu-hando never edits or deletes SpoolEase
  spools.
- SpoolEase keeps a spool's `added_time` through edits: with its ID, it identifies one spool record.

## Principles

1. Nothing is deleted on either side by bambu-hando. Used up is shown as 0 g on 3DFP, which keeps the
   spool's history and can be undone.
2. A question is asked once. Every answer is remembered in the link book and only comes back when what it
   was about changes.
3. Automatic only on clear evidence; otherwise ask, showing the evidence.
4. SpoolEase is the physical truth (scale, tags, shelves); 3DFP is the record (catalog, purchase, drying,
   calibration). Values flow toward the side that can't measure them.
5. Deferred by default: a new spool reaches 3DFP at the next sync, which reads the spool list anyway and
   batches updates. A manual trigger runs the same planner on chosen spools.

## The link book (version 2)

`configDir()/3dfp-links.json`, one book per 3DFP account and SpoolEase console, holds:

- **Spool links**: SpoolEase id ↔ 3DFP short code, with the weights both sides last agreed on, the tag
  last written, and a **fingerprint**: SpoolEase `slicer_filament` and `added_time`, the 3DFP
  `filament_id`, and the grams each side last showed.
- **Filament links**: SpoolEase CSV code → 3DFP catalog filament id. Several codes may point at one
  filament (a SpoolmanDB preset and a 3DFP import of the same product); a code points at one filament.
  Recorded on every link, add and import, and by the answers below.
- **Brand aliases**: brand spellings taught by a link across them ("OVERTURE 3D" is "Overture").
- **Answers**: remembered decisions (distinct, local only, duplicate, deleted on 3DFP, used up, keep),
  each keyed so it falls away when its subject changes.
- **Location map**: SpoolEase location → 3DFP saved location name.

Version 1 books are migrated on first read; nothing in them is lost.

## A. Where a spool first appears

| # | Scenario | Before | Decision |
|---|---|---|---|
| A1 | Console, one catalog filament fits | Auto add | Auto add, recording the filament link |
| A2 | Console, Bambu Lab RFID spool (`GF` code) | Name match only | Name match, SpoolEase's brand "Bambu" being Bambu Lab and its color matched by Bambu Lab's five-digit code when both names end with one (never another brand's number) ("Bambu Green (10501)", as SpoolEase and 3DFP's catalog both name it), else by name without it; when still unresolved, read the candidates' `bambu_tag_id` (one call each, only for spools that could have a tag). SpoolEase keeps both of the spool's tags (`;`-joined; a struck-out `-<uid>` is ignored): either one matches, only the first is sent, and a 3DFP spool holding the other tag of a linked spool is a duplicate |
| A3 | Console, filament not in the catalog | Empty suggestion every run | 3DFP is searched for the spool's brand, material and type first (a call a page until it fits, at most 5 calls a run; a line done or refused again only after 30 days, one cut short by other lines, the quota or an error next run; never for a spool without a brand, material or color name); one fit is then added like A1. Still none: ask once: local only (remembered per CSV code), or add as the nearest filament with a note. The TUI also offers its own online search (1 call) |
| A4 | Console, several catalog filaments fit | Suggestion every run | Ask once, remembered per CSV code as a filament link |
| A5 | bambu-hando Add (SpoolmanDB, JSON) | Next sync | Next sync by default; `3dfp sync --only <id>` and the TUI's "Push to 3DFP now" run the same planner on those spools |
| A6 | bambu-hando "more like this" of a known filament | Name match again | Added as the linked filament, no name matching |
| A7 | `3dfp import` | Linked at once | Also records the filament link |
| A8 | Created on 3DFP | Offered for import | Unchanged (Bambu Lab spools stay refused) |
| A9 | Created on both sides by hand | Linked if 1:1 | Unchanged; uneven counts follow B3/B4 |
| A10 | BambuStudio preset with no spool | Nothing | Never automatic: a preset isn't a spool you own. The Check tab lists presets without a spool, and "Create spool from this preset" runs the Add flow from Weights on; it then reaches 3DFP like A5 |

## B. Is it the same thing?

| # | Scenario | Before | Decision |
|---|---|---|---|
| B1 | 1:1, the same | Linked | Unchanged |
| B2 | N:N of one filament | Ambiguous every run | Pair automatically only when evidence separates them, strongest first: `external_id`, tag, assigned location, weight (best beats second best by more than `WEIGHT_TOLERANCE_G`), SpoolEase `added_time` vs 3DFP purchase date. Otherwise ask once, showing the evidence, with "pair them any way" as an answer |
| B3 | 2 SpoolEase : 1 3DFP, one filament | Ambiguous | One answer: link this one, add the other |
| B4 | 1 SpoolEase : 2 3DFP | Ambiguous, the second hidden | One answer: link this one, import the other |
| B5 | Variant: same name, different formula (Overture Digital Blue, old and new) | Auto added as the wrong filament, or ambiguous | A spool whose CSV code has no filament link, meeting a filament already linked to another code, is a **variant** and never auto added or linked. Answers: different filament (local only, remembered per CSV code, reopened when a newly cataloged filament fits better), add as the nearest filament with a note, or the same filament after all (adds the filament link) |
| B6 | Brand spelled differently | Never matched; `--link` works | A link across spellings teaches a brand alias |
| B7 | Linked under a wrong color or filament, then corrected | Link kept blindly | Caught by the fingerprint (C5) |
| B8 | One physical spool entered twice on one side | Looks like B3 | A "duplicate" answer: bambu-hando names the record to delete by hand and remembers the pair |

## C. After linking

| # | Scenario | Before | Decision |
|---|---|---|---|
| C1 | Weight changes in SpoolEase | Pushed to 3DFP | Unchanged |
| C2 | Weight changed by hand on 3DFP | "Weigh" | Unchanged: SpoolEase can't take a weight from us |
| C3 | Deleted in SpoolEase | Unlinked; 3DFP keeps stale grams | Last known ≤ `USED_UP_G` (50 g) or under 5% of the label weight: set 3DFP to 0 g. More left, or unknown: ask once: used up or given away (0 g), deleted by mistake (offer `3dfp import` to recreate it), or keep 3DFP as it is (unlink) |
| C4 | Deleted on 3DFP | Re-added in the same run | Never re-added on its own. Remembered as deleted on 3DFP with its date; asked only when filament was left: re-add, or keep it SpoolEase-only |
| C5 | Filament changed on one side | Link kept blindly | Fingerprint check. A 3DFP merge (alias) or a change that fits the filament links: updated silently. Otherwise ask: keep the link, replace the 3DFP spool (new spool of the new filament with the same grams and tag, notes "replaces <code>", the old one set to 0 g: 2 calls, since 3DFP can't change a spool's filament), or unlink |
| C6 | Empty spool reused, tag rewritten | Tag moves on 3DFP | A new SpoolEase spool: the tag moves (3DFP clears it from the old spool), the old SpoolEase spool follows C3. The same record reused: C5 |
| C7 | SpoolEase reuses a deleted spool's ID | Unknown | A different `added_time` under a linked ID is a different spool: the old one follows C3, the new one is matched as new |
| C8 | Catalog merge or renamed color | Links survive | Unchanged |
| C9 | Link book lost | Rebuilt from `external_id` | Unchanged (filament links rebuild from the spool links on the next run) |
| C10 | A link moves to another 3DFP spool and the old one's update fails | The old spool keeps the SpoolEase ID and tag, shown as a duplicate | The book records the failed clear (`cleanups`, with the spool's tags then when the tag was to go), and the next run plans a `leftover` row from that record alone: its ID cleared, and the tag when it's the spool's, as read, or else one the record names that no SpoolEase spool holds (the spool under the ID may be a new one reusing it, which the record can't tell apart): an unread one is read first (a call), and the row waits until it is, since 3DFP's list names no `bambu_tag_id` and its `bambu_tag_uid` only ever tells a match; clearing a real tag is worse than a duplicate left showing a run longer. The ID by itself isn't proof, since another console may name its own spool with the same number. Only while the old spool still names the ID and the SpoolEase spool is linked to another, or to none for good: gone from SpoolEase with no question keeping its link, or settled where it is (kept off 3DFP, deleted there, a duplicate); the record goes once it's made or no longer applies, and waits while a question or an answer holds either spool (the old one a candidate of an `ambiguous` row, answered a duplicate or kept apart, the link a `changed` or `spoolease-deleted` one, the spool `held` under a reused ID) or the SpoolEase spool is linked nowhere yet (a spool `--only` leaves out counts as linked where it was); meanwhile the old spool is never linked to it by that ID, nor imported (`3dfp import` refuses it: its ID would be written over). When another SpoolEase spool is linked to the old one meanwhile, with no tag of its own to write there, the old tag goes in that link's update, by the same rule (when it isn't the spool's, a tag the record names, never one a SpoolEase spool holds); while the tag is unread, that update holds back its ID, so the record isn't lost with the tag still on. Not when another console's book links it, nor when it's used up (C3's 0 g row finishes it) |

## D. Fields

| Field | Direction | Decision |
|---|---|---|
| Weight | SpoolEase → 3DFP | Unchanged (`weightVerdict`) |
| Tag | SpoolEase → 3DFP | Unchanged |
| `external_id` | → 3DFP | Unchanged |
| Location | SpoolEase → 3DFP | The **assigned** location (where it lives; the actual one includes AMS slots and would change every print), through the location map; an unmapped location is reported, never guessed. Never written to SpoolEase |
| Notes | SpoolEase → 3DFP, on add only | The API takes notes only on `POST`; after that the two sides keep their own |
| Purchase and drying dates | 3DFP only | Used as pairing evidence (B2), never copied |
| Calibration | 3DFP → presets | A changed `spool_properties` is seen in the list for free; bambu-hando asks before spending the call to update the presets |

## E. Environment

| # | Scenario | Decision |
|---|---|---|
| E1 | Several consoles, one account | Unchanged (books per console, `linkedElsewhere`) |
| E2 | Several 3DFP accounts | Unchanged (books per account) |
| E3 | Another app's `external_id` | Unchanged: never overwritten |
| E4 | Quota runs out mid-apply | Unchanged: stops, keeps what was done; every new read (tags, replacements) is counted in the plan's calls |
| E5 | Local catalog stale or empty | The TUI offers one online search; the CLI prints the search command |
| E6 | TUI and CLI syncing at once | A lock file around plan and apply; the second waits or refuses |
