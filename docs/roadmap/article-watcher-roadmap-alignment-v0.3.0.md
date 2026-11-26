# Article Watcher roadmap alignment, blueprint v0.3.0

**Roadmap source:** [Voelgoed Article Watcher End-to-End Blueprint v0.3.0](Voelgoed_Article_Watcher_End_to_End_Blueprint_v0.3.0.docx), supplied by the project owner on 21 November 2026.

This note records how that roadmap relates to Plane VAW-27 and VAW-28 and to the repository contracts on 21 November 2026. The blueprint labels itself a planning and implementation roadmap. Its proposed phases, schemas, folder layouts and future behavior do not approve architecture changes or authorize production operations.

Keep each blueprint version as a separate source artifact. This v0.3.0 copy is the owner-supplied file. Earlier v0.1.0 and v0.2.0 decisions remain in the VAW-27 Plane history. The standalone v0.2.0 architecture document was not available during the VAW-28A review, so this note does not claim to reproduce it.

## VAW-27 SharePoint lane amendment (26 November 2026)

For new routed sponsored packages, the owner approved a company-first physical namespace under `automated-workflow/promosie-artikels`. Each company folder contains `00-raw-unedited`, `01-ready-for-wp`, and `02-drafts-created`. The [VAW-39 read-only amendment](VAW-39-routed-singleton-read-only-v0.1.0.md#company-first-namespace-amendment-v020) specifies identity checks and versioned evidence. The approval covers this layout decision only. Historical pilot records, existing folders and the rest of the VAW-27 proposal retain their separate authority.

## Authority and completed scope

- **VAW-27** records read-only architecture findings and proposed multi-company package and review lanes. Its v0.2.0 comments clarify the RAW → READY → DRAFT → REVIEW/SCHEDULE direction and the late-date exception policy. The issue says its proposals do not authorize live changes.
- **VAW-28** records the upstream editorial-preparation goal and says planning only. Its accepted VAW-28A handoff was limited to offline UTF-8 TXT and Markdown preparation against the existing v0.4.0 parser and CTA contract.
- **PR #4** merged that VAW-28A slice at `27055acca1feced30e63b136a11be7beb556cba9`. The checked-in [offline preparation guide](../offline-editorial-preparation.md) and [implementation](../../src/editorial-preparation.ts) describe an in-memory library. It does not connect to the Worker, SharePoint, Teams, WordPress or D1.
- This PR preserves the roadmap and records alignment only. It does not change VAW-27 or VAW-28 authority, the importer, the scanner, or a production system.

## Repository contracts

### Article and CTA source format

The [v0.4.0 parser](../../src/article-content.ts) expects numbered `Opskrif` and `Samevatting van artikel` headings, followed by one or more consecutively numbered `Subopskrif` sections and one `Oproep tot aksie` section. It accepts up to 24 body sections. Optional numbered Google keyword, hashtag and target-market sections may follow the CTA. The parser retains Google keywords that begin with `#`; it has no parsed output fields for hashtag or target-market content. The VAW-28A preparation library rejects populated trailing metadata that this parser would discard.

The [CTA parser](../../src/promo-cta.ts) accepts legacy free-text closing copy. A structured CTA uses `CTA opskrif`, `CTA teks`, `CTA bestemming`, `CTA knoppie` and `CTA slot`; `CTA beeld` is optional and accepts `featured` or `none`. Structured destinations must pass the parser's public HTTPS URL checks. The [ACF writer](../../src/promo-wordpress.ts) writes and verifies exactly one post-local repeater row with automatic placement. For structured CTAs, the closing text comes from that row; the article builder only adds a separate closing paragraph for legacy free-text CTAs.

The blueprint's sample manifest is expressly illustrative. It is not a checked-in schema. Its sample field names and release rules need approval and reconciliation with the v0.4.0 parser, CTA writer and D1 records before implementation.

### Import and publication behavior

The [current importer](../../src/article-pipeline.ts) scans files directly inside each configured client's `01-ready-for-wp` folder and archives processed source files and paired images to `02-drafts-created`. Cron and authenticated `/sync` use the CSN client and a one-file run limit. The importer uses SharePoint item IDs and eTags with D1 checkpoints; it does not discover the proposed per-job folder, signed manifest or full-package lifecycle.

The importer creates WordPress drafts. The `/approve` route in [the Worker](../../src/index.ts) returns HTTP 410; authenticated editorial approval, future scheduling and publication reconciliation are not implemented there. The [WordPress CTA renderer](../../wordpress/qa/vaw-20-promotional-cta-preview.php) is a QA preview path, not a public renderer. Its approximate 60% placement and closing CTA behavior do not establish production rendering.

The blueprint reports a controlled CSN QA run and a disarmed scanner after that run. This repository change does not independently re-read deployed Worker, D1, WordPress or SharePoint state. Re-read operational state before any future live action.

## Discrepancies to resolve before affected implementation

| Area | Repository or recorded authority | Blueprint proposal | Required handling |
| --- | --- | --- | --- |
| SharePoint lanes | The importer expects client-level `01-ready-for-wp` and `02-drafts-created` folders. VAW-27 v0.2.0 proposed `00-inbox`, `01-ready-for-wp`, `02-needs-review` and `03-drafts-created`. | The v0.3.0 example uses `00-raw-unedited`, `01-ready-for-wp`, `02-drafts-created` and `90-needs-attention`. | Keep both proposed layouts distinct. Approve one layout and migration path before changing routing or moving files. |
| Job identity and package | VAW-28A uses a caller-supplied job ID in memory and binds media by source ID or an explicit waiver. The importer still claims individual SharePoint source files and eTags. | A durable company-scoped job register, manifest, source hashes and complete job-folder moves. | The manifest and persistent job model are future contracts. Define and approve them before integrating the offline library or changing import discovery. |
| CTA count and image | The v0.4.0 parser supports one CTA block. Structured ACF import writes one row. The CTA image may reuse the featured image or be `none`. | One CTA row for now, with possible future multiple-card use of the repeater. | Keep imports at one structured row. Repeater capacity does not authorize multiple generated cards. |
| Date authority | VAW-27's later clarification and VAW-28A agree that a missing or past date is a publication exception. A safe candidate or draft may proceed; an editor must decide the date before scheduling or publishing. The importer currently supplies a suggested timestamp, not an approved job date. | A job-record planned date with separate editorial, import and publication states. | Preserve the approved exception policy. Define the authoritative date field and transitions before adding scheduling behavior. |
| Scope of Pipeline A | The merged VAW-28A implementation handles local UTF-8 TXT/Markdown normalization and validation. RTF/DOCX extraction, substantive rewriting, persistence and SharePoint handoffs remain future work. | Deterministic extraction, controlled AI editing, canonical packaging and SharePoint movement. | Treat those capabilities as roadmap items. Authorize each slice against VAW-28 and test source fidelity before integration. |
| Public rendering and Nova | The checked-in renderer is an authenticated QA preview. The repository does not contain the public renderer or Bricks migration. | Public CTA rendering and a portable Bricks/ACF adapter are future phases. | Keep both behind separate design, compatibility and release approvals. |

## Use in future slices

Before each implementation slice, name its Plane issue and acceptance criteria, check the relevant versioned blueprint, and compare the proposed behavior with the checked-in parser, CTA and importer contracts. Record unresolved conflicts and obtain owner approval before changing a substantive architecture or business rule. Keep new roadmap amendments as new, dated versions with their decision status stated.

This roadmap does not authorize SharePoint moves, scanner activation, WordPress writes, publication, deployment, credential changes or production permission changes.
