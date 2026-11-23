# VAW-45 trusted READY provider composition

This source-only Node 24 pilot composes `prepareTrustedReady()` and `LocalArticleJourney`. It adds no Worker route, dispatch capability, production binding, credential loader, automatic editor, deployment or scanner activation. VAW-44 and VAW-33 remain Blocked. Gate B remains CLOSED. Master Gate must independently review the complete candidate and its exact CI before a separately authorized staging trial.

## Provider boundary

`composeTrustedReady()` accepts both exact setups, one selected setup, an isolated local D1 handle and its independently verified database identity, a private existing journal directory, three distinct Ed25519 public keys, an explicit decision callback, an independent checkpoint signer and an injected Graph transport. Importing the module has no provider effects. No private keys or provider credentials are stored in source. The private executable wrapper must bind its actual imports/source SHA, actual pilot D1 identity and current provider permissions to independently authenticated authority. A caller-supplied identity string alone does not prove those facts.

The pair must contain `company-1/e2e-20261123-company-1` and `company-2/e2e-20261123-company-2`. Their folder, parent and original IDs must be disjoint. The signed grant binds the exact setup digest and the ordered pair digest. Setup digests use SHA-256 over `JSON.stringify(setup)`, as the existing producer contract does. Property ordering is part of these signed bytes. The Graph adapter fixes article-first TXT and original JPEG names, sizes and hashes to the VAW-44 fixture inventory. The generic producer retains its existing supported input behavior.

The authority grant payload has kind `ready-grant-v1`, `setupDigest`, `pairDigest`, operator/editor identities, `human: true`, integer `issuedAt`/`expiresAt` and explicit permissions `raw:read`, `ready:create`, `editor:decide`. The operator's trusted authority key verifies its signature. Current authority is checked before admission, review and every ownership assertion. Receipt expiry holds replay until separately authorized reconciliation; the provider never invents a renewed grant.

The editor callback receives the exact candidate text, report, featured selection and complete existing `Binding`. It returns an independently signed `ready-editor-v1` payload containing the setup digest, time window, `human: true` and explicit approve/reject `ReviewDecision`. The editor key authenticates it. Actor, company, job, revision, attempt, candidate hash and report hash must match. There is no production signing or auto-approve implementation. Test keys and synthetic human assertions are mocks only.

## Graph storage

`createTrustedReadyGraphStorage()` permits metadata/content reads only for the bound RAW and READY folders and their verified files in the approved drive. It validates exact parent/drive/ID, original eTags, sizes and hashes, before/after content metadata and complete pagination. Duplicate IDs, case collisions, unexpected subfolders, pagination loops or foreign next links fail closed. Inventories have a 16-file and 20-page cap; metadata bodies have a 256 KiB cap and content a 4 MiB cap. Requests carry a 30-second abort signal; the injected transport must honor it. Transfer origins must be independently approved exact HTTPS SharePoint/OneDrive origins. Download/upload requests carry no Graph authorization header from this adapter and reject redirects. The wrapper must use a separate credential-free transfer transport.

The only mutation is `createUploadSession` by exact READY parent/name with conflict behavior `fail`, followed by one bounded upload. Existing files are never replaced. RAW has no write method, and no folder creation or archive method exists. An uncertain create is accepted only after exact bound read-back with matching bytes. A missing or conflicting read-back holds the operation. The original upload session may remain unresolved; do not retry it or rename around a conflict without supervised reconciliation.

The storage adapter is a low-level capability. The trusted producer enforces approval, journal/D1 ordering and the marker guard; callers must use the composition, not invoke a marker write directly.

## Ownership and independent journal

The local pilot requires one canonical, owner-controlled existing directory with mode 0700 on a filesystem that supports atomic exclusive file creation and file/directory fsync. Files are mode 0600, single-link regular files opened without following symlinks. All participating processes must share that directory. This is not a multi-host distributed lock or an operating-system boundary against another process with the same UID or an administrator.

A scope hashes `{databaseId, company, job}`. Atomic `O_EXCL` creation of `<scope>.lock` establishes exclusive ownership. Its random token, scoped key, PID and Linux boot/process-start identity bind the owner. Every artifact creation, checkpoint and D1-ready transition is preceded by an ownership assertion. There is no lease or time-based takeover. Success releases only the exact owned lock after final verification. Any exception retains it, including uncertain effects and malformed evidence. A running writer cannot resume after another writer legitimately acquires the same lock because automatic takeover does not exist.

`recoverFileProducerOwnership()` is a separate explicit operation. An authority-signed `ready-ownership-recovery-v1` receipt must bind the exact setup, lock byte digest, operator, stopped-writer assertion and current time window. Linux process identity must establish that the original process is no longer running. A separate operator-owned reconciliation callback must confirm all uncertain provider outcomes. Live recovery requires its own authorization and independently reviewed evidence. A live PID, missing evidence or concurrent recovery holds the lock. Recovery does not repair artifacts, reset D1, create evidence or delete the journal. If recovery itself is interrupted, its mutex remains held for manual reconciliation.

The immutable `<scope>.journal` is independent of D1. The independent producer signer returns the exact envelope, which is verified, exclusively created, fsynced and read back before D1 READY. It includes the signed editor receipt. Existing evidence is verified and reused byte-for-byte; it is never re-signed or reconstructed from a D1 row. Partial or invalid journal files hold the job.

Its signed payload uses the merged preflight's existing `article-watcher-producer-v1` envelope shape: `databaseId`, `sourceSha`, `rowDigest`, `checkpoint`, plus scope/editor proof. `rowDigest` describes the exact intended READY row before commit. The producer verifies the actual committed row against the immutable checkpoint afterward. The existing read adapter can consume this journal directly when the separately approved private authority supplies its path and matching expected row/manifest digests. This source change does not supply current preflight authority or prove a live preflight passes.

## Lifecycle and recovery

The existing journey remains the only lifecycle owner. Audit milestones correspond to these guards and effects:

- Before `received`, authenticate exact setup, verify complete RAW and exact source revision, and establish that the existing READY folder is empty. Failed admission creates no Graph artifacts or D1 journey row. Acquiring the local ownership file is itself a local coordination effect.
- `received` moves to `awaiting_review` with the exact candidate binding. An authenticated reject ends at `rejected`, with no READY artifacts. Missing/invalid approval or other preparation failures preserve a `needs_attention` audit row. They do not authorize output creation.
- Approval allows article, original image and report staging. After another RAW/ownership check, the immutable journal is recorded. Only then may the journey commit D1 `ready`.
- Verify committed D1 and checkpoint, create/read the exact canonical manifest, verify all package bytes and inventory, recheck RAW, and create `READY` last. Final release verification reads the marker, manifest, package and durable provenance again.
- D1 failure after journal leaves `needs_attention`; a process interruption can leave `awaiting_review`. After explicit stopped-writer ownership recovery, both states can commit only the exact existing authenticated checkpoint, with exact intake, staged hashes/inventory, empty manifest fields and current RAW. A guarded update prevents changing another state. No second editorial decision or journal is generated.
- A committed READY row with a missing manifest/marker reuses its checkpoint and creates only missing release files. Lost D1 responses reconcile against the committed row. A complete terminal replay performs reads and local lock coordination only, with no Graph artifact writes, reviews, journal writes or duplicate D1 rows.
- Rejected or unjournaled interrupted states hold explicitly on replay. There is no automatic reset, cancellation inference or re-review. Missing/forged journal, changed RAW, changed destinations, conflicting files and uncertain ownership require supervised reconciliation. A marker with invalid provenance never authorizes repair.

The source tests use mocked Graph and signing providers, isolated local D1, and separate Node processes for ownership contention and stopped-writer recovery. They establish source behavior only. Real tenant/site/drive mappings, effective grants, empty target folders, scanner exclusion, journal signer custody, executable wrapper integrity and provider outcomes remain trial prerequisites.

## Offline acceptance evidence

The preserved starting work is in the owner's private local state outside Git. The existing branch and baseline `2d5aa0d3edb2e9966cb3a1e3c025237011eb950a` were retained. `origin/main` still matched that SHA at verification. Exact-main CI run `45212504688` was independently read back as completed/success for that SHA.

All commands below ran with `/home/jcschoeman96/.local/share/mise/installs/node/24.21.0/bin` first in PATH. `node --version` returned `v24.21.0`.

- `npx tsc --noEmit`: exit 0.
- `npm test -- --run`: 8 files, 73 tests passed.
- `npm run test:offline -- --run`: 15 files, 468 tests passed, including all existing producer, dispatch, fixture and preflight source-contract tests.
- `npx vitest --config vitest.node.config.mts run test/trusted-ready-provider.node.spec.ts test/trusted-ready-graph.node.spec.ts`: 2 files, 30 tests passed. This includes actual independent-process contention and signed stopped-writer recovery.
- `php -l wordpress/qa/vaw-20-promotional-cta-preview.php`: no syntax errors.
- `/home/jcschoeman96/.local/share/gitleaks/8.30.1/gitleaks dir . --redact=100 --no-banner`: exit 0, no leaks found.
- `git diff --check`: exit 0.

The two new release tests failed first because the partial adapter rejected `manifest.json` and `READY`. They passed after the create-only release path was completed. The hash/size admission tests likewise failed before fixture enforcement. Recovery tests reproduced the interrupted `awaiting_review` and rejected-terminal replay failures before their fixes.

The source acceptance breakdown follows the ten requested requirements:

1. Exact company/job/folder admission: Graph binding, fixture, parent, wrong-job and alias tests.
2. Complete bounded RAW reads: pagination-loop, case collision, revision/hash/size and stream-cancellation tests.
3. Create-only READY writes: conditional upload assertions, collision rejection and exact read-back tests.
4. Authenticated exact editorial approval: signed composition plus missing, forged, stale, wrong report/company and automatic-decision negatives.
5. Durable exclusive ownership: independent-process contention, interrupted lock retention, ownership-loss and signed stopped-writer recovery tests.
6. Independent immutable checkpoint: persistence/replay, immutable conflict and signature-tampering negatives, plus the composition's preflight-compatible signed record assertions.
7. Verified D1 READY transition: isolated local D1 tests, failed commit recovery and lost committed-response reconciliation.
8. Marker-last release: complete fixture composition, existing missing-marker replay and package/marker digest checks.
9. Safe replay and interruption recovery: no additional Graph writes/review on terminal success, no duplicate D1 rows, rejected terminal replay and journaled interrupted-state recovery.
10. Read-only preflight compatibility: the existing preflight source-contract suite passes; new signed journal fields match its unchanged producer receipt contract. A real preflight remains a separate authorized operation.

Changed-file inventory is `src/trusted-ready.ts`, `src/local-article-journey.ts`, `src/trusted-ready-graph.ts`, `src/trusted-ready-provider.ts`, `test/trusted-ready.node.spec.ts`, `test/trusted-ready-graph.node.spec.ts`, `test/trusted-ready-provider.node.spec.ts` and this document. No Worker bindings, migrations or package dependencies changed. The pre-existing untracked `.vscode/settings.json` remains outside the change.

Author assessment: IMPLEMENTATION, VAW-45. Source criteria PASS 10/10. Implementation Score 9/10: requirements 4/4, observed local verification 3/3, correctness/architecture/risk 1/2, handoff 1/1. The remaining risk is the deliberately narrow trusted-host/local-filesystem contract and reliance on independently reviewed private transports, signing custody and authority. Confidence 90%, a subjective estimate based on local tests and read-only local review. Local source verification is VERIFIED for these bytes; candidate CI and Master Gate approval must be reported separately in the PR. Merge readiness remains NOT_VERIFIED_FOR_MERGE until Master Gate checks the exact diff, head/base, CI, contracts and unresolved findings. No score grants trial or merge authority.

Official references checked during implementation: [Graph createUploadSession](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0) for exact-parent create sessions and conflict behavior, and [D1 prepared statements](https://developers.cloudflare.com/d1/worker-api/prepared-statements/) for guarded updates and result metadata. These references do not verify real provider state.
