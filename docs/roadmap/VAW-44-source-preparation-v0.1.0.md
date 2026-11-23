# VAW-44 synthetic staging source preparation

Owner-approved test identities are `company-1` with job `e2e-20261123-company-1` and `company-2` with job `e2e-20261123-company-2`. Source articles are `article-1.txt` and `article-2.txt`; their original featured images are `image-1.jpg` and `image-2.jpg`. These are fictional identities, not existing provider resources. Gate B remains CLOSED.

## Implementation plan

Use subagent-driven-development for bounded implementation and independent source review. All tests use injected transports or local test databases. No staging credentials may be loaded.

- Add an explicit allowlisted company option to the existing staging Graph store, preserving the legacy synthetic default. Bind each fictional company to its exact approved job. Reject cross-company paths before transport access. Test separate folder and archive resolution, collision behavior and legacy compatibility.
- Prepare two distinguishable canonical TXT articles and valid, distinguishable JPEGs locally. Record byte hashes. Test the actual editorial preparation and parser path, explicit original image association and distinct company-scoped keys. Fixture validation supplies no editor approval or trusted producer signature.
- Keep dispatch HTTPS enforcement. The preferred deployment-free resolution is an independently verified HTTPS endpoint for the same isolated staging backend. No such endpoint is established by this source work. An HTTP dispatch exception requires a separately approved versioned contract amendment and tests before implementation; the preflight exception grants no write authority.
- Review producer, preflight and dispatch provider obligations. Record remaining live adapter gaps rather than treating the legacy runner or folder store as a trusted producer implementation.
- Run TypeScript, Worker and offline tests, PHP syntax, diff checks and available secret scanning. Inspect the complete final diff and request Master Gate review in a focused PR. Source integration does not complete VAW-44.

## Exact proposed resource layout

Under the existing approved workflow root, each of `00-raw-unedited`, `01-ready-for-wp` and `02-drafts-created` has separate `company-1` and `company-2` parents. Each job is a child of its matching company parent. Provisioning must record real IDs and revisions; this document supplies no invented IDs. RAW contains the named original article and image. READY uses the existing producer's canonical job-based names, report, manifest and last-written READY marker. Archive retains the exact READY folder ID.

WordPress categories are proposed as `Company 1 — E2E Test` and `Company 2 — E2E Test`. Their actual positive IDs must be distinct and independently read back. Use only an approved test Teams channel. Do not infer test-only status from a saved route.

## Execution approval requirements

Before any live invocation, the owner must approve the named human operator, editor authority, exact source SHA, complete input hashes, actual folder/category IDs, destination fingerprints, isolated pilot D1, independent producer journal and valid time window. Review the exact private executable wrapper, imports and bytes; authenticate distinct signing keys out of band and verify current signed receipts, effective grants and host isolation. Confirm scanner exclusion for both company paths.

Approve provisioning separately: at most two company parents per lane where absent, two RAW job folders and two empty READY job folders, two original files per RAW job, and two dedicated categories where absent. Existing objects require verified identity and ownership; ambiguous or occupied job folders block. Never overwrite, rename around a collision or choose another job ID automatically.

Preparation approval covers conditional artifact creation only in the exact empty READY folders, durable isolated D1 preparation records, an immutable editor decision and independent producer checkpoint. Preserve original bytes. Journal before D1 READY commit; release the READY marker last. Missing journal or uncertain ownership blocks recovery.

Dispatch approval separately enumerates two drafts, two media uploads/featured associations, two complete ACF configurations, two test notifications and two same-ID conditional archive moves. It must bind the exact pair approval digest and attempt. Current read/write permissions must cover only approved destinations. No scheduling, publishing, production mutations, scanner activation or deployment is included.

On uncertainty, preserve evidence and hold the affected job. Never automatically repeat an ambiguous notification, draft creation or move. Recovery needs independent provider readback and separate reconciliation authority. Cleanup or deletion is not implied. Safe terminal replay must verify existing drafts, images, ACF, unique notifications and archived IDs without creating duplicates.

## Acceptance evidence

Independently read back both RAW inventories and hashes, editorial decisions, READY inventories/marker/journals/D1 rows, a real passing pair preflight, each draft/category/image/six ACF values, exactly one matching test notification per job and each archived same folder ID. Record cross-company rejection and safe replay evidence. Until all stages pass, report the actual partial result. Canonical TXT fixtures cover the supported TXT path only.

## Remaining source and runtime blockers

This source change supplies the legacy store's company binding and local content fixtures only. It does not compose the complete live pilot. `prepareTrustedReady` still needs an exact-ID storage adapter with conditional creation in existing READY folders, authenticated editorial review, exclusive durable ownership and an independent immutable producer journal. The legacy `GraphPackageStore` is not that adapter: it can create folders and implements a different interface.

`dispatchReadyPair` still needs company-bound provider composition for complete metadata/inventories, bounded reads, draft/media/ACF writes, unique Teams message readback and conditional same-ID archive moves. Existing synthetic recovery and input loaders retain their original single-company scope; do not use them unchanged for this pair. Current private D1 identity, permissions, scanner exclusion, test Teams isolation, folder/category mappings and WordPress backend isolation have not been verified in this source-only work.

The HTTPS dispatch boundary remains blocked on the verified staging endpoint or separately approved amendment described above. No HTTP dispatch bypass is included. The previously recorded `enableDefensive` constructor-option precision issue in the read adapter remains outside this change; it must be corrected and verified before treating an explicit SQLite defensive setting as evidence.

The future read-only CLI is `node scripts/external-e2e.mjs --preflight-two-company APPROVAL_JSON AUTHORITY_JSON READ_ADAPTER_MJS` on Node 24. The three arguments must be actual reviewed private absolute paths with signed evidence and exact hashes. This is command syntax, not a runnable invocation or execution approval. Do not import the executable adapter before its independent review and separate invocation authority.
