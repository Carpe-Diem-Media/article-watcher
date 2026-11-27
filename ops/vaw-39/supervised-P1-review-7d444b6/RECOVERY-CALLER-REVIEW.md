# VAW-39 private recovery caller review

[Master Gate offline release](https://app.plane.so/symphony-development/browse/VAW-39#comment-f36df16c-af95-4eb3-b33b-9a8d73753745) · [Reconciliation handback](https://app.plane.so/symphony-development/browse/VAW-39#comment-1cabf3b8-1b13-498b-8756-2c0fc1266cb7) · [Recovery recommendation](https://app.plane.so/symphony-development/browse/VAW-39#comment-6e78918c-9fa0-4f5f-9f21-f57cbcbe0c7d) · [Replacement execution acceptance](https://app.plane.so/symphony-development/browse/VAW-39#comment-2f8156e3-c557-40a8-89e1-97bb31de14fc) · [Owner replacement scope](https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a)

## Findings and changes

- **P1.1.** `run-supervised-recovery.mjs` pins the certified checkout and accepted private binding. `recovery-caller.mjs` reconstructs read-only policy, intake and provider dependencies from the original approval and PASS records. It uses the exact serialized dispatch entry and original owner provenance. `assertRecoveryAttempt()` compares the new attempt, key and reduced effects. `continuation.mjs` binds core route and recovery ownership to the newly acquired session. The normal handoff closure is never called for Onderwys recovery.
- **P1.2.** `recovery-grant.mjs` reads an ordinary decision from an owner-only directory and regular 0600 file via a bounded `O_NOFOLLOW` read. It checks digest, strict structure, distinct Plane decision, original actor and operator, source, locked scope, fixed 20-minute interval, STOP and WITHDRAWN. The reviewed invocation supplies the pinned digest of the independently authenticated owner record. The loader does not authenticate Plane independently. There is no grant issuance command.
- **P1.3.** Before release the caller rereads the stopped lock, writer identity, approval and grant, original active policy and taxonomy, PASS and journals, exact full Graph RAW and READY bytes, archive-lane absence, staging isolation and scanner checks, full WordPress draft and media inventory, explicit ACF observation, and paginated Teams state. The held and peer snapshot digests are checked before and after the reconciliation callback. The certified helper rechecks lock bytes and writer identity. Authority is rechecked before attempting acquisition, before checkpoint repair, and on every guarded dispatch effect. A competing acquisition is denied by the certified exclusive lock. If authority stops in the gap after a successful release, no replacement lock is acquired and no import checkpoint is changed.
- **P1.4.** The caller captures the literal certified ACF presence response during bounded readback. Only `present:false, verified:false` classifies absence. Missing, malformed or conflicting responses fail closed. The certified explicit absence check still runs before the write. Observed exact CTA or card identities can only be adopted when they match the newly approved observations. An unknown or sending notification checkpoint does not enter this continuation.

## Review-only invocation contract

Use the Node 24 launcher and original approved credentials only after independent acceptance and an authorized, separately authenticated owner grant. The four new executing files must be installed in a 0700 private directory with 0600 file modes. The original ordinary approval and binding stay pinned and separate. A STOP or WITHDRAWN marker stays effective. This package grants no permission to install or run the following command.

```sh
node --env-file="<existing staging.env>" <private-source-dir>/run-supervised-recovery.mjs \
  <certified-checkout> <original-approval.json> <installed-supervised-binding.mjs> \
  <separately-approved-recovery-grant.json> <approved-grant-sha256> <approved-private-source-sha256>
```

All supplied paths are absolute. The source digest is SHA-256 of the compact JSON array of pairs `[filename, sha256]` in the launcher order. The launcher checks the four executable hashes on disk via that collection digest. It independently checks the four accepted private executable digests and replacement manifest against constants. The application commit is `7402e775c952086493a4b38b08888c3d6c461e57`, tree `9f7cb3773889b3fa92d033209690cfd079111907`. Application main and the previously accepted installed source stay unchanged.

## Proposed grant scope, NOT AUTHORIZED

The exact schema is in `recovery-grant.mjs`. The outer fields are `kind`, `owner` (actor, reference, approvedAt), `operator`, `subject`, `attemptId`, `startsAt`, `expiresAt` and `writerSettled`. Store compact UTF-8 JSON with an optional final LF. A separate authenticated owner decision must name the actual operator and attest settlement of the exact stopped writer. No grant bytes, real decision reference, attempt ID or time window have been issued.

The subject binds the application SHA and tree, private source digest, original approval, allocation, stopped PID and process-identity digest, dispatch claim and prior attempt, exact lock, both snapshots, manifest, both journals, policy, route, both PASS records, destinations and provider evidence. It also binds the exact draft 116552, attachment 116553, category 646 only, verified content/media, current CTA/card classifications, READY location and remaining effects. The prior scope is documented in CONTINUATION-REVIEW.md and pinned in the launcher. The original dispatch claim digest is `7701a164f9a02aad2919bf78386c539bf1266637ab6440d3bbfe93e261c50094`. Destinations digest is `bd7084e38264f9cc6a11662bd8ebe1bc580d449c0a18e8dbfe3dc3f8a8aa8230`. The provider digest derived offline from the prior readback is `903cc5513224241a6f7c896e88f8966c25d0fb9156fa0df3c710a379360d8538`. Refresh scope before authorizing any operation. The prototype evidence recorded promotion, Teams and archive as missing. Only these verified missing effects should be considered for the proposed grant. No draft/media writes, Vakansie writes or publication are covered.

After acceptance, separately review the exact grant and window against credential validity, verify current scope and settlement, release the stopped owner and acquire a fresh owner, and continue Onderwys by adopting the draft and media. Verify terminal provider state before running Vakansie under separate fresh bounded authority. Verify both jobs, perform authorized read-only replay, and recheck RAW and Onderwys 001 exclusion. Existing per-request timeouts apply. The offline fixture cannot establish that live recovery will fit the 20-minute window.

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

## Executing source SHA-256

- Launcher `49e094a0ac94eca07a38fa4b1c1f20377832d939d804dbb5f18adc51dafe5435`
- Caller `8026965f808c392b3d171f42f358fe8c7ff4bf73dd19e8cb00b0f6df8b659446`
- Grant loader `943a7da9b387b2ac313dcd9f93272fcbd1beb5da8a167db312b18f6538e4d5f0`
- Continuation `d9aa1924733c7e65ff91ac4bc8d991b9af896a541b234d826b98c8ffbbadb31b`
- Launcher source collection `442895d77b88544e560adf1c92f2fe63c2ef4db406a12bd8a0a6e0202cd5683b`

## Observed offline results

The focused suite exited 0 with 29 tests, including the previous adoption and replay cases, real private file admission, STOP and withdrawal, claim/snapshot/peer drift, unknown Teams delivery, unchanged lock bytes on denial, a live writer, interrupted recovery and a competing acquisition. The separate full caller scenario exited 0. It used the original certified supervised fixture for policy, preparation and interrupted handoff, then the private caller and grant loader with actual certified provider adapters and fresh synthetic D1. Changing exact RAW or READY bytes and supplying malformed or conflicting ACF readback preserved the old lock bytes and checkpoint snapshot. The successful synthetic recovery kept a single matching draft and attachment, sent one card, archived one folder, left the peer snapshot unchanged and replayed with no new effects. Scope and original source mismatches denied before ownership release.

The full scenario uses a fake clock and synthetic provider transports. It does not model live provider latency or certify a future grant. Node syntax checks passed and the launcher without required arguments returned `BLOCKED / RECOVERY_USAGE` with exit 1 before opening a provider or database connection. Application main, the real lock and stored state, historical allocations, and installed private source were preserved.

The unchanged certified regression command exited 0 with 151 tests across five suites. The generated caller command selected one recovery scenario, which passed with 93 other cases filtered out. The staged Gitleaks scan with 8.30.1 found no leaks. The held operational lock SHA-256 and all installed private source hashes matched the accepted baseline after the tests.
