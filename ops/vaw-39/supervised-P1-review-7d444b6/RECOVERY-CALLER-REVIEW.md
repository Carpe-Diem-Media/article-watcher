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
  <approved-grant-sha256> <approved-private-source-sha256> <exact-separately-verified-Plane-comment-URL>
```

All file paths are absolute. The trusted wrapper checks launcher ownership, permissions, path and exact SHA-256 before starting Node. The launcher does not verify itself before its first instruction. The built-ins-only bootstrap checks source and binding paths, private modes, STOP and WITHDRAWN before importing private code. The private source digest is a trusted invocation input. It is SHA-256 of the compact JSON array of pairs `[filename, sha256]` in launcher order, in the launcher order, including the SHA-256 of the certified tracked approval loader as its final entry. The executable member hashes are calculated at runtime. The reviewed recovery binding file hashes and provisioning manifest are separately hardcoded. The recovery copy of the private binding and observer has new fingerprints. The original approved binding digest stays pinned separately and its approval is never rewritten. Node major 24 is enforced. The installed and loaded TypeScript versions must match the integrity-bearing TypeScript package entry in the certified package lock. Install dependencies using the trusted lockfile before an authorized run.

The launcher validates the existing approval and exact grant independently of the terminal answer. The human must verify the exact Plane author, content, scope, approval time and OS-to-human operator mapping, then type the full confirmation line on TTY stdin and stdout. The grant's OS UID and username must match the current real user and effective UID. The launcher creates a 0600 write-once confirmation receipt in the grant's 0700 directory before importing the binding or opening D1. It rechecks the receipt digest and authorization at subsequent guarded boundaries. The parent verifies the environment and CA file digests against the grant and starts the Node 24 worker after confirmation. The worker receives the receipt digest and scoped credentials through private IPC, rebinds the parent invocation and current receipt, and verifies the CA fingerprints in Node's actual extra trust store. No startup preload options or provider credentials are put in the worker environment. The worker parses approved dotenv bytes into a scoped credentials object and clears that object in a finally path. The operator must unset the delegated token in the supplying shell after use.

The receipt records the human operator, real UID and username, UTC confirmation time, stdin and stdout TTY evidence, exact Plane reference, grant and private source digests, job key, post and attachment IDs, original claim, lock and prior attempt identities, permitted effects, and the fixed start/expiry. Its name includes the exact stopped-lock digest. A second confirmation for that lock in this directory fails `O_EXCL`. An interrupted run remains held for independent disposition. Do not remove a receipt to retry.

## Proposed grant scope, NOT AUTHORIZED

The exact schema is in `recovery-grant.mjs`. The outer fields are `kind`, `owner` (actor, reference, approvedAt), `operator`, `osOperator` (UID and username), `subject`, `attemptId`, `startsAt`, `expiresAt`, `writerSettled` and `startup` (protected dotenv SHA-256, absolute private CA path and CA SHA-256). Store compact UTF-8 JSON with an optional final LF. A separate authenticated owner decision must name the actual operator and attest settlement of the exact stopped writer. No grant bytes, real decision reference, attempt ID or time window have been issued.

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

## Grant lifecycle

- **Issued.** An independent owner records the exact recovery scope and operator mapping in Plane. The trusted operator pins the protected grant bytes and exact decision reference. Issuance alone produces no operational effect.
- **Active.** Inside the fixed window, with current source, scope and no STOP/WITHDRAWN, the matched human confirms in a terminal and creates the receipt. The receipt consumes the invocation opportunity for that stopped-lock digest. Certified ownership and current observations still gate every write.
- **Withdrawn.** STOP, WITHDRAWN, changed grant bytes or removed authority deny further operations. Withdrawal is terminal for the grant. Keep receipts and any held ownership.
- **Expired.** At expiry all further mutations are denied. Expiry is terminal, not evidence of writer exit or provider settlement.
- **Consumed.** The write-once receipt prevents a second start for the original stopped-lock digest. Once the dispatcher records terminal D1 evidence, the claim and terminal state also prevent a repeated write attempt. Interrupted consumption remains held. A later recovery requires a new reconciliation and separate approval of the exact current stopped state.

## Executing source SHA-256

- `run-supervised-recovery.mjs` `ec0eb378ba11d8c9e457fad148981a3a9e6a27d9659e8556d911097e7aa3b940`
- `recovery-caller.mjs` `3d838bdb834cf7331f485bec5f2250a21bf1b254398ce3eb1a3139ab08773ee8`
- `recovery-grant.mjs` `4624ea2a16eb23f9c6380ea77c2269f9603a4b9491cc6aa255a0324a7db4be25`
- `continuation.mjs` `006b9b0ac8e0dfc8d355fcc5a89d1e27aeb57797e24e7693cc9ef66e2b7526b2`
- `recovery-process.mjs` `f2741e35e575d5286da1c09e1af4d90d9c2bd0e05fd7cc86d228f4f0578a2d02`
- `src/supervised-approval.ts` `5bfef8d2eb1666948157e0d8f8096274108bce5520bc320e4328e60e0876c887`
- Source collection `3ab1cf713aef087bc0232eed3210d5084e1072ca511e39ee997a41e396981e7d`
- `verified-recovery-invocation.sh` `db30addea420f98b198531ad9b2d494d45638f3235b5ed56b6807759b63d0809`
- `supervised-binding.mjs` `6fd6d9841bcc02107bef69353c1a6b7d335c09a1e6cfe4ac15a7e1f508805952`
- `supervised-staging-observer.mjs` `5f153d307686b2095acf3f130410c3c8b4a3bc04128aed14d20f0da5a0067cd3`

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

The process fixture invokes the actual observer with synthetic Wrangler and ss executables and records each received environment. Git receives PATH and noninteractive Git config controls. ss receives PATH only. Wrangler receives PATH, HOME, XDG_CONFIG_HOME, and the optional existing API token and account ID for the scanner read. HOME and XDG_CONFIG_HOME allow existing Wrangler OAuth configuration. Child telemetry is disabled. The provider worker receives the narrowly scoped startup environment and approved CA path. The D1 dependency inherits that credential-free worker environment. Microsoft, Graph, WordPress and Teams webhook credentials stay out of those child environments. The trusted wrapper disables startup overrides. The worker clears scoped provider credentials on success and failure.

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
