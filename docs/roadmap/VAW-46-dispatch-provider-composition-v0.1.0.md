# VAW-46 dispatch provider composition

The owner approved the VAW-28 two-company package dispatch contract v0.1.0 for source-only implementation on 2026-11-24. This slice composes the existing `dispatchReadyPair()`, `LocalArticleJourney` and article importer. It adds no Worker route, scanner activation, credential loader, deployment or publication capability. Master Gate remains the independent final reviewer. Gate B remains CLOSED; VAW-44 and VAW-33 remain Blocked.

## Baseline and scope

Baseline is `eeaa7a1edafd9921396cd43bc187ac54e8e3bc25`. The author independently read the actual logs of [exact-main CI 45334319047](https://github.com/Carpe-Diem-Media/article-watcher/actions/runs/45334319047). They show Node 24, TypeScript, PHP syntax, 73 Worker tests, 492 offline tests and Gitleaks passing. This baseline evidence does not certify the changed candidate.

Only `company-1/e2e-20261123-company-1` and `company-2/e2e-20261123-company-2` are permitted. Their TXT and JPEG originals use the existing VAW-44 fixture inventory. Production credentials and real target mappings remain outside source. The old synthetic runner's HTTP loopback and PNG checks do not establish this composition's acceptance.

## Provider boundaries

`dispatch-graph.ts` exposes complete bounded reads and one conditional archive move. It checks exact drive, folder ID, parent, job name, valid revisions and original identities. Case collisions, extra package artifacts, foreign or incomplete pagination, and changed bytes reject. Downloads use separate credential-free HTTPS transfers to exact approved SharePoint or OneDrive origins. An archive mutation uses `If-Match` and changes the parent of the existing READY folder ID. It creates no folders, replaces no originals and verifies the package after moving it. A lost move response holds the job for explicit read-back recovery.

`dispatch-wordpress-teams.ts` binds each provider to the exact HTTPS Novamira endpoint, category, staging database and uploads fingerprints, source key and manifest digest. WordPress mutations create drafts, upload the approved original JPEG as featured media, and use the existing ACF helper. Read-back checks exact draft provenance and content, media hash/MIME/parent/thumbnail and all six CTA values with the approved active placement. Teams delivery uses an opaque private credential reference. Read-back must find exactly one matching card and draft edit link in the exact approved channel with complete bounded pagination.

The dispatcher passes its existing guard into each restricted adapter. Each actual mutating HTTP request invokes that guard after preparatory asynchronous reads. A successful earlier assertion does not authorize a later request after expiry or loss of ownership. The private injected transport must honor abort signals, bind credentials to the approved request destination and avoid hidden retries of mutations.

## Durable ownership

`dispatch-session.ts` uses a separate dispatch lock namespace in an existing canonical private directory. Every participating process must share that directory on a filesystem supporting exclusive file creation and fsync. Directory mode is 0700; lock files are single-link regular files with mode 0600, opened without following symlinks. Scope includes D1 identity, company and job. Sorted acquisition prevents the two-company pair from acquiring its locks in conflicting orders.

Locks have random ownership tokens and Linux boot/process-start identities. There is no expired-lock takeover. Failure retains ownership evidence; success releases the exact owned locks after final assertions. Partial acquisition failure releases only locks acquired by that invocation before its work began. This is a single-host coordination contract, not protection against a process with the same UID or an administrator.

Explicit ownership recovery requires a fresh authority signature binding the exact lock digest, database, scoped key, operator and stopped writer. Linux process identity must independently establish that the old writer has stopped. Provider reconciliation must confirm settled outcomes before release. A failed or interrupted recovery retains its recovery mutex. Time expiry alone never establishes that a remote effect cannot still commit.

## Existing lifecycle

No replacement business state machine is introduced. The durable READY journey, importer checkpoints and sticky `dispatch:claimed` event remain authoritative.

- Admission verifies both companies' immutable approvals, signed producer journals, exact D1 READY rows, released package inventories and current target authority before either company writes to a provider. Missing or conflicting evidence is rejected rather than reconstructed.
- The importer checkpoints draft creation, featured media and promotion in its existing fields. Every provider mutation requires current signed authority and exclusive ownership. Any lost response preserves the last durable checkpoint and holds the affected job.
- Notification moves through the existing pending, sending, sent or unknown states. A send with an uncertain result never authorizes another send. Only exact unique card read-back can establish delivery during separately approved recovery.
- Archive follows confirmed draft, media, ACF and notification verification. The same prepared folder ID moves to the approved archive parent. Terminal verification checks the archive package, draft, card and D1 processed/journey/import records.
- A completed pair may be verified again under explicit read-only authority. Historical evidence retains its signatures and original bytes; replay grants no permission for new effects.

Recovery, final changed-file inventory and exact-candidate verification evidence are recorded with the completed source candidate and PR. No live trial has been performed or authorized by this document.

## Recovery transitions

| State | Guard | Effect | Interrupted outcome | Terminal condition |
| --- | --- | --- | --- | --- |
| Before claim | Both released packages and active authority match | Record the sticky claim | Retain ownership. A stopped-writer decision with no claim must prove absence of D1 and provider effects | Claim recorded or stopped owner released |
| Claimed | Exact source, current grant and exclusive ownership | Create draft, attach JPEG, write CTA through importer checkpoints | Hold at the last durable checkpoint | Draft, attachment and CTA verified |
| Sending or unknown | Exact draft and approved Teams channel | Send once, then read back | Hold. An unknown send can only adopt a unique existing card | Verified card and processed row |
| Archive pending | Verified draft and card, exact folder ID, revision and destination | Move using If-Match | Hold. Recover by reading the original ID in the approved archive parent | Archived importer and awaiting-editor journey |
| Terminal | Current read authority and matching provider and D1 records | Read back the existing result | Fail closed on drift | Same result with zero mutations |

Call `releaseStoppedOwner(key)` under separate signed stopped-writer authority before resuming a held dispatch from a new process. The ownership receipt binds the previous lock. The recovery decision binds the exact D1 snapshot, provider read-back, prior attempt and audit history. Fresh independent evidence must corroborate those digests and the settled effects. A continuation may use only the effects named by both the current execution receipt and the recovery decision. The dispatcher checks the signed recovery window again at checkpoint repair and mutation boundaries.


## Durable read-back evidence

The dispatcher records the verified Teams message ID and WordPress post ID in the existing event history before the importer can mark notification as sent. Recovery records an adopted message in the guarded recovery event. Archive and terminal replay compare the approved draft's attachment ID with the D1 checkpoint and the current Teams message ID with the recorded identity. A waiver requires a null attachment ID. Card discovery starts with the scoped job so a conflicting manifest digest cannot hide a duplicate.

The offline stopped-writer test prepares both signed READY packages in a separate process, interrupts dispatch immediately after the durable claims and waits for that process to exit. It reopens the same isolated D1 state, verifies the provider outcomes and signed receipts, then runs the real importer through both archivals and verifies zero-effect replay. Both claim-only recoveries must record their audit events.


Recovery rereads the complete signed provider snapshot before releasing a stopped writer's lock and immediately before the guarded D1 repair. A replacement artifact with the same bytes and a different item ID or revision invalidates the signed evidence. The recovery digest applies to these boundaries. Once repair commits, legitimate provider changes proceed under effect-specific guards.

The offline recovery matrix covers a committed Teams card with a lost response, a committed archive move with interrupted finalization, and an interruption after the first recovery audit commits. The subsequent recovery must present the complete prior-attempt history. These checks run on local Miniflare D1. The full-row JSON comparison exceeds hosted D1's documented 32-argument SQL function limit. [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
