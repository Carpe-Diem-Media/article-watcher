# VAW-39 private recovery caller review

[Master Gate offline release](https://app.plane.so/symphony-development/browse/VAW-39#comment-f36df16c-af95-4eb3-b33b-9a8d73753745) · [Reconciliation handback](https://app.plane.so/symphony-development/browse/VAW-39#comment-1cabf3b8-1b13-498b-8756-2c0fc1266cb7) · [Recovery recommendation](https://app.plane.so/symphony-development/browse/VAW-39#comment-6e78918c-9fa0-4f5f-9f21-f57cbcbe0c7d) · [Replacement execution acceptance](https://app.plane.so/symphony-development/browse/VAW-39#comment-2f8156e3-c557-40a8-89e1-97bb31de14fc) · [Owner replacement scope](https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a)

## Findings and changes

- **P1.1.** `run-supervised-recovery.mjs` pins the certified checkout and accepted private binding. `recovery-caller.mjs` reconstructs read-only policy, intake and provider dependencies from the original approval and PASS records. It uses the exact serialized dispatch entry and original owner provenance. `assertRecoveryAttempt()` compares the new attempt, key and reduced effects. `continuation.mjs` binds core route and recovery ownership to the newly acquired session. The normal handoff closure is never called for Onderwys recovery.
- **P1.2.** `recovery-grant.mjs` reads an ordinary decision from an owner-only directory and regular 0600 file via a bounded `O_NOFOLLOW` read. It checks digest, strict structure, distinct Plane decision, original actor and operator, source, locked scope, fixed 20-minute interval, STOP and WITHDRAWN. The reviewed invocation supplies the pinned digest of the independently authenticated owner record. The loader does not authenticate Plane independently. There is no grant issuance command.
- **P1.3.** Before release the caller rereads the stopped lock, writer identity, approval and grant, original active policy and taxonomy, PASS and journals, exact full Graph RAW and READY bytes, archive-lane absence, staging isolation and scanner checks, full WordPress draft and media inventory, explicit ACF observation, and paginated Teams state. The held and peer snapshot digests are checked before and after the reconciliation callback. The certified helper rechecks lock bytes and writer identity. Authority is rechecked before attempting acquisition, before checkpoint repair, and on every guarded dispatch effect. A competing acquisition is denied by the certified exclusive lock. If authority stops in the gap after a successful release, no replacement lock is acquired and no import checkpoint is changed.
- **P1.4.** The caller captures the literal certified ACF presence response during bounded readback. Only `present:false, verified:false` classifies absence. Missing, malformed or conflicting responses fail closed. The certified explicit absence check still runs before the write. Observed exact CTA or card identities can only be adopted when they match the newly approved observations. An unknown or sending notification checkpoint does not enter this continuation.

## Review-only invocation contract

First verify the wrapper against the reviewed commit using an independent trusted copy and verify the expected launcher SHA-256 from that commit. Run the wrapper from a real terminal with the trusted Node 24 binary and original protected staging environment file. These instructions do not authorize installation or execution.

```sh
sh <trusted-verified-recovery-invocation.sh> <absolute-node24> <reviewed-launcher-sha256> \
  <existing-staging.env> <private-dir>/run-supervised-recovery.mjs <certified-checkout> \
  <original-approval.json> <installed-supervised-binding.mjs> <separately-approved-recovery-grant.json> \
  <approved-grant-sha256> <approved-private-source-sha256> <exact-separately-verified-Plane-comment-URL> <approved-node24-sha256>
```

All file paths are absolute. The trusted wrapper checks launcher ownership, permissions, path and exact SHA-256 before starting Node. The launcher does not verify itself before its first instruction. The built-ins-only bootstrap checks source and binding paths, private modes, STOP and WITHDRAWN before importing private code. The private source digest is a trusted invocation input. It is SHA-256 of the compact JSON array of pairs `[filename, sha256]` in launcher order, including the SHA-256 of the certified tracked approval loader as its final entry. The executable member hashes are calculated at runtime. The reviewed recovery binding file hashes and provisioning manifest are separately hardcoded. The recovery copy of the private binding and observer has new fingerprints. The original approved binding digest stays pinned separately and its approval is never rewritten. Node major 24 is enforced. The installed and loaded TypeScript versions must match the integrity-bearing TypeScript package entry in the certified package lock. Install dependencies using the trusted lockfile before an authorized run.

The launcher validates the existing approval and exact grant independently of the terminal answer. The human must verify the exact Plane author, content, scope, approval time and OS-to-human operator mapping, then type the full confirmation line on TTY stdin and stdout. The grant's OS UID and username must match the current real user and effective UID. The launcher creates a 0600 write-once confirmation receipt in the grant's 0700 directory before importing the binding or opening D1. It rechecks the receipt digest and authorization at subsequent guarded boundaries. The parent verifies the environment and CA file digests against the grant and starts the Node 24 worker after confirmation. The worker receives the receipt digest and scoped credentials through private IPC, rebinds the parent invocation and current receipt, and verifies the CA fingerprints in Node's actual extra trust store. No startup preload options or provider credentials are put in the worker environment. The worker parses approved dotenv bytes into a scoped credentials object and clears that object in a finally path. The operator must unset the delegated token in the supplying shell after use.

The receipt records the human operator, real UID and username, UTC confirmation time, stdin and stdout TTY evidence, exact Plane reference, grant and private source digests, job key, post and attachment IDs, original claim, lock and prior attempt identities, permitted effects, and the fixed start/expiry. Its name includes the exact stopped-lock digest. A second confirmation for that lock in this directory fails `O_EXCL`. An interrupted run remains held for independent disposition. Do not remove a receipt to retry.

## Proposed grant scope, NOT AUTHORIZED

The exact schema is in `recovery-grant.mjs`. The outer fields are `kind`, `owner` (actor, reference, approvedAt), `operator`, `osOperator` (UID and username), `subject`, `attemptId`, `startsAt`, `expiresAt`, `writerSettled` `startup` (protected dotenv SHA-256, absolute private CA path and CA SHA-256), and `admission` (allocation, targets, workflow recipient and executable evidence). Store compact UTF-8 JSON with an optional final LF. A separate authenticated owner decision must name the actual operator and attest settlement of the exact stopped writer. No grant bytes, real decision reference, attempt ID or time window have been issued.

The subject binds the application SHA and tree, private source digest, original approval, allocation, stopped PID and process-identity digest, dispatch claim and prior attempt, exact lock, both snapshots, manifest, both journals, policy, route, both PASS records, destinations and provider evidence. It also binds the exact draft 116552, attachment 116553, category 646 only, verified content/media, current CTA/card classifications, READY location and remaining effects. The prior scope is documented in CONTINUATION-REVIEW.md and pinned in the launcher. The original dispatch claim digest is `7701a164f9a02aad2919bf78386c539bf1266637ab6440d3bbfe93e261c50094`. Destinations digest is `bd7084e38264f9cc6a11662bd8ebe1bc580d449c0a18e8dbfe3dc3f8a8aa8230`. The provider digest derived offline from the prior readback is `903cc5513224241a6f7c896e88f8966c25d0fb9156fa0df3c710a379360d8538`. Refresh scope before authorizing any operation. The prototype evidence recorded promotion, Teams and archive as missing. Only these verified missing effects should be considered for the proposed grant. No draft/media writes, Vakansie writes or publication are covered.

After acceptance, separately review the exact grant and window against credential validity, verify current scope and settlement, release the stopped owner and acquire a fresh owner, and continue Onderwys by adopting the draft and media. Verify terminal provider state before running Vakansie under separate fresh bounded authority. Verify both jobs, perform authorized read-only replay, and recheck RAW and Onderwys 001 exclusion. Existing per-request timeouts apply. Before both stopped-lock authorization checks the caller requires at least 15 minutes remaining. This conservative reserve uses the measured five-minute interrupted handoff, the additional remaining effects and repeated preflight, and the existing 15-second WordPress/Teams and 30-second dispatch Graph read timeouts. It does not predict live latency. If reconciliation uses too much of the window, the original lock remains held; a failure after the recovery mutex is created preserves it. There is no renewal.

## Offline reproduction

Use Node 24.14.1 and a clean disposable detached certified Git worktree with existing dependencies. The fixture generator asserts the exact baseline, copies the private test modules, and makes one deterministic change to the synthetic source SHA so it equals the synthetic supervised execution SHA. It creates an additional scenario from the certified supervised test fixture. It does not edit certified application code or weaken an assertion. The synthetic prior writer case substitutes the identity of a real exited subprocess because the prior fixture handoff ran in the test process. Focused ownership tests also create a held lock directly through the certified helper in a separate process.

```sh
node "$PRIVATE_REVIEW_BUNDLE/install-offline-fixtures.mjs" "$DISPOSABLE_CERTIFIED_CHECKOUT"
cd "$DISPOSABLE_CERTIFIED_CHECKOUT"
npm run test:offline -- test/support/continuation.node.spec.ts
npm run test:offline -- test/supervised-recovery.generated.node.spec.ts -t "with recovery caller"
```

Run the certified regression suites in the unchanged certified checkout.

```sh
npm run test:offline -- test/dispatch-recovery.node.spec.ts test/pinned-route-recovery.node.spec.ts test/dispatch-session.node.spec.ts test/dispatch-wordpress-teams.node.spec.ts test/routed-staging.node.spec.ts
```

## Pass 4 admission evidence

- The externally trusted wrapper uses fixed system utility paths and pins the absolute Node executable by SHA-256. The worker uses the same executable. Git and ss are fixed root-owned regular files. Wrangler uses the verified CLI file under the certified checkout and the pinned Node executable, with a restricted environment and no shell wrapper.
- The grant pins the protected allocation manifest file and the path, device and inode of the four evidence directories and physical SQLite file. The launcher also independently pins the reviewed manifest digest and host identities. It checks the Miniflare parent hierarchy and any SQLite sidecars before opening the binding. The grant and the receipt include these pins. A new clone cannot substitute for the existing physical allocation even with identical bytes.
- The launcher requires the original job-specific targets next to the allocation, compares the configuration copy's destination fields, and checks five individually pinned PASS observations against the original reference values and approved recovery scope. The local pair allocation has no job-specific `targets.json`. The configuration copy contains only `database` and `uploads` in its verification object. No pair exemption or complete scoped evidence set was established. The caller therefore remains blocked for this allocation.
- The named operator must inspect the actual Power Automate action and record the exact workflow identity, tenant, team and channel in a protected recipient observation. It binds the approved credential reference and webhook digest, includes the operator and UTC observation time, and must be within 20 minutes when checked and at or before the owner approval timestamp. The separate approved grant pins its digest and workflow identity. The launcher rechecks it before admission and directly before the Teams POST. The historical recipient boolean is insufficient. A fresh authorized observation was outside this offline pass.

## Grant and execution lifecycle

The grant and the execution attempt have separate lifecycles.

- **ISSUED → ACTIVE.** A separate owner decision is recorded in a protected grant. Source, scope, operator, and evidence checks pass inside the fixed 20-minute window. The active grant awaits human TTY confirmation and receipt creation.
- **ACTIVE → CONSUMED.** The matching operator confirms the exact scope in a real terminal and the write-once private receipt is committed. The receipt binds the allocation and workflow evidence as well as the claim and operator. CONSUMED is terminal even if the worker never starts.
- **ISSUED or ACTIVE → WITHDRAWN.** A withdrawal, invalidated authority, or STOP blocks consumption and preserves the grant and acquired evidence.
- **ISSUED or ACTIVE → EXPIRED.** The fixed deadline ends the opportunity to confirm. No renewal is automatic. WITHDRAWN and EXPIRED are terminal for an unconsumed grant.

After consumption, the execution attempt follows the existing evidence:

1. **Confirmed.** The private receipt exists. The worker must revalidate it, the exact operator, grant, startup trust, source, allocation and evidence.
2. **Preflight.** Fresh scoped read-only checks establish the current providers, staging boundary and prepared package. The previous lock is retained.
3. **Stopped-owner reconciliation.** Compare the exact writer, lock, snapshots and durable effect records. Require at least 15 minutes remaining before release. The reserve is a conservative guard and carries no completion guarantee.
4. **Ownership release.** The certified helper may release only the reconciled stopped owner. Preserve the recovery mutex or other held evidence if interrupted.
5. **New ownership acquisition.** Certified ownership and checkpoint comparisons bind the new attempt. A competing owner or changed state blocks admission.
6. **Guarded effects.** Adopt verified draft and media. Execute only the separately authorized missing effects, under live scope, checkpoint, recipient, STOP and deadline checks.
7. **Awaiting editorial review.** Certified terminal D1 and provider evidence establish completion. Publication requires separate human action.
8. **Held/blocked.** STOP, expiry, lost authority, uncertain effects or state conflicts after receipt halt the attempt. Preserve the receipt, applicable lock or mutex, and checkpoints. Fresh reconciliation and separate authority are required for further writes. The consumed grant stays consumed.

The existing grant, receipt, lock, mutex and D1 evidence record these boundaries. No new lifecycle table is required.

## Executing source SHA-256

- `run-supervised-recovery.mjs` `bab1f9b1899e2a5155a1b34289aa0179b6b9d4f84fd4943849a29cec7f5abccb`
- `recovery-caller.mjs` `11e2c063ae9a18b575d376742033467f0a34c8d4512501637dd75c9ca30f45e6`
- `recovery-grant.mjs` `d21b08f1c4d7f4e83899a125cb91f0919c195b42f1231d0afb33a02ff8700139`
- `continuation.mjs` `006b9b0ac8e0dfc8d355fcc5a89d1e27aeb57797e24e7693cc9ef66e2b7526b2`
- `recovery-process.mjs` `497be15c3f7e8fe0f772817dcf853ddee85a6b7435d9f95b310d888db8203f38`
- `recovery-evidence.mjs` `ae3ecd58efdf742fc5e543a2b3326a41c0416ea096d75bdd8da6e72d107dc261`
- `src/supervised-approval.ts` `5bfef8d2eb1666948157e0d8f8096274108bce5520bc320e4328e60e0876c887`
- `Source collection` `226222099e8b798aacaeeb4e0ebd35902335972d3efa555c53e296f8f5e23671`
- `verified-recovery-invocation.sh` `00a0f1ed7fb438099bddd1927bf7114f3621ddeb4b43a360714491cde60aba73`
- `supervised-binding.mjs` `c626b5b3216189b2877b7a2ebe136c66c4bd7cd07c66c05d9d480a5901fd7e3c`
- `supervised-staging-observer.mjs` `cd945f9c6a853860122066a628c786290cea706c4a661e412ff774d6e8a740dd`
- `supervised-targets.mjs` `712c8775d41644334b1629ba720923cd789d3a101eb431683661d8f0c1bb5cfd`
- `routed-providers.mjs` `1a5e9d132f16640f43f89a5f2234be7099308e8858c19dd516077c4e3f059333`
- Allocation manifest `55e8e18dfc8f47ee08a9c0f873f9f397db5d604e91887925d35cd6f2ffae379a`

## Master Gate correction tests

```sh
python3 "$PRIVATE_REVIEW_BUNDLE/test-recovery-launcher.py" "$CERTIFIED_CHECKOUT" "$ABSOLUTE_NODE24"
```

The Linux PTY suite uses the real wrapper and launcher with generated synthetic pins and a synthetic binding marker. It exercises tampered private modules, wrong launcher/checkout hashes, private file permissions and links, exact approval/grant/reference controls, wrong OS operator, non-TTY, cancellation, EOF, wrong confirmation, STOP/WITHDRAWN before and during the prompt, and write-once receipt admission. The actual binding connection boundary is reached only after the receipt exists. The separate full recovery scenario uses the actual certified provider and dispatch adapters with synthetic provider transports and isolated D1. Neither test contacts staging.

The exact preceding candidate was `af476ea592de1147816b8cb13e877b36f5760c17`, parent `efa1d8f7f5887e3be0e9f81d5e057441fa5c81ab`. Its eight-file diff had six additions and two modifications, 900 additions and 35 deletions. The corrections amend the continuation, focused fixture, caller, grant loader, launcher, full scenario include and review report. They add the trusted wrapper and PTY test. The fixture generator, installed binding sources, and STOP sentinel remain unchanged.

The second correction uses a clean detached certified checkout for the PTY command. That fixture temporarily removes and restores the tracked approval loader, tests tampering, and injects an ignored executable in the disposable tree. Do not point it to a working or operational checkout.

```sh
node "$PRIVATE_REVIEW_BUNDLE/test-recovery-process.mjs"
```

The process fixture invokes the actual observer with a synthetic Wrangler CLI and demonstrates that the hostile ss shim is ignored. It records the Wrangler and worker environments. Git receives PATH and noninteractive Git config controls. ss receives PATH only. Wrangler receives PATH, HOME, XDG_CONFIG_HOME, and the optional existing API token and account ID for the scanner read. HOME and XDG_CONFIG_HOME allow existing Wrangler OAuth configuration. Child telemetry is disabled. The provider worker receives the narrowly scoped startup environment and approved CA path. The D1 dependency inherits that credential-free worker environment. Microsoft, Graph, WordPress and Teams webhook credentials stay out of those child environments. The trusted wrapper disables startup overrides. The worker clears scoped provider credentials on success and failure.

The certified loader is tracked at `7402e775c952086493a4b38b08888c3d6c461e57:src/supervised-approval.ts`, blob `c9ede1ce542daedffef7b7d44fb410aee5a010ca`. No substitute was added. The loader authenticates the exact original approval bytes against the trusted pin and validates approved owner, operator, allocation, pair, destinations, original references and STOP. Grant expiry governs the continuation. Source admission rejects all untracked source including ignored files and validates loaded application modules against tracked blobs. The certified v0.4.0 document also exists in that tree. The review branch carries its unaltered original text and a proposed recovery addendum pending owner approval.

The technical decision `f36df16c-af95-4eb3-b33b-9a8d73753745` is excluded along with existing prohibited references. The exact manually verified separate owner decision remains mandatory.

## Observed second-correction verification

Commands ran with Node 24.14.1 and the certified baseline. Provider tests used local synthetic TLS and synthetic adapters only. The fixture generation and execution worktrees were detached. The snippets below preserve result output and exit status.

```text
npm run test:offline -- test/dispatch-recovery.node.spec.ts test/pinned-route-recovery.node.spec.ts test/dispatch-session.node.spec.ts test/dispatch-wordpress-teams.node.spec.ts test/routed-staging.node.spec.ts
Test Files 5 passed (5)
Tests 151 passed (151)
Duration 222.51s
exit 0

node "$PRIVATE_REVIEW_BUNDLE/install-offline-fixtures.mjs" "$DISPOSABLE_CERTIFIED_CHECKOUT"
exit 0

npm run test:offline -- test/support/continuation.node.spec.ts
Test Files 1 passed (1)
Tests 33 passed (33)
Duration 136.99s
exit 0

npm run test:offline -- test/supervised-recovery.generated.node.spec.ts -t 'with recovery caller'
Test Files 1 passed (1)
Tests 1 passed | 93 skipped (94)
Duration 38.63s
exit 0

python3 "$PRIVATE_REVIEW_BUNDLE/test-recovery-launcher.py" "$CLEAN_DETACHED_CERTIFIED_CHECKOUT" "$ABSOLUTE_NODE24"
PASS: 37 actual launcher cases, including TLS and the post-receipt worker boundary
exit 0

node "$PRIVATE_REVIEW_BUNDLE/test-recovery-process.mjs"
PASS: worker, Wrangler and ss exact environments; token cleanup on success and failure; scanner and listener fail closed
exit 0
```

The PTY suite retains the previous 26 cases and adds CA tests, loader integrity tests, technical-release denial and Git environment checks. A synthetic Git recorder fixture initially failed before its assertions due to its generated script; the corrected recorder passed both exact-environment and failing-child cases. No real approval, receipt, installation, lock release, D1 mutation or provider write occurred. Live Cloudflare authentication and end-to-end staging timing were outside the offline release.


## Pass 4 offline results

The [18:06 UTC Master Gate decision](https://app.plane.so/symphony-development/browse/VAW-39#comment-a279a85b-c24b-43fc-ab30-943401d62c6d) remains the review authority. The following commands ran under Node 24.14.1. Launcher tests used a separate detached certified checkout, synthetic grant data, a local TLS-only probe, and a synthetic binding. Its Wrangler CLI file was copied from the installed dependency and set to mode 0644 inside that disposable checkout. Other dependencies were resolved from the local certified checkout's existing installation. The real dependency copy has mode 0664 and will fail the CLI write-permissions check until a trusted installation is prepared separately.

```text
npm run test:offline -- test/dispatch-recovery.node.spec.ts test/pinned-route-recovery.node.spec.ts test/dispatch-session.node.spec.ts test/dispatch-wordpress-teams.node.spec.ts test/routed-staging.node.spec.ts
Test Files 5 passed (5); Tests 151 passed (151); exit 0

node "$PRIVATE_REVIEW_BUNDLE/install-offline-fixtures.mjs" "$DISPOSABLE_CERTIFIED_CHECKOUT"
exit 0
npm run test:offline -- test/support/continuation.node.spec.ts
Test Files 1 passed (1); Tests 33 passed (33); exit 0
npm run test:offline -- test/supervised-recovery.generated.node.spec.ts -t "with recovery caller"
Test Files 1 passed (1); Tests 1 passed, 93 skipped by filter (94); exit 0

python3 "$PRIVATE_REVIEW_BUNDLE/test-recovery-launcher.py" "$CERTIFIED_CHECKOUT" "$ABSOLUTE_NODE24"
PASS: 49 actual launcher cases, including TLS and the post-receipt worker boundary; exit 0
"$ABSOLUTE_NODE24" "$PRIVATE_REVIEW_BUNDLE/test-recovery-process.mjs"
PASS: worker and Wrangler environment readback; fixed ss environment and hostile shim ignored; token cleanup and failure holds; exit 0
"$ABSOLUTE_NODE24" --test "$PRIVATE_REVIEW_BUNDLE/test-recovery-recipient.mjs"
Tests 7 passed (7); six denial cases had zero sends; exit 0
gitleaks git --staged --redact --no-banner
no leaks found; exit 0
```

The launcher rejected shims for stat, id, dirname, realpath, sha256sum, git, ss, node and Wrangler without invoking them. Separate checks rejected wrong Node and Wrangler hashes. Both a redirected allocation manifest and a byte-identical SQLite/lock clone substituted at the original path were rejected before binding import or receipt creation. The original synthetic database and lock bytes were preserved. Missing original targets and a nonmatching evidence reference blocked admission. Changed, stale, incomplete or mismatched Teams recipient evidence blocked both admission and the direct send guard.

The operational placement and live workflow recipient remain unverified. The allocation still lacks the original job-specific targets and the five scoped evidence references. This pass did not query the staging services, open the real D1, make an operational grant or receipt, change installation, release ownership, touch STOP or resume either handoff. Independent review and separate owner authorization remain required.
