# VAW-39 interrupted handoff review

[Read-only release and recovery recommendation](https://app.plane.so/symphony-development/browse/VAW-39#comment-6e78918c-9fa0-4f5f-9f21-f57cbcbe0c7d) · [Replacement execution acceptance](https://app.plane.so/symphony-development/browse/VAW-39#comment-2f8156e3-c557-40a8-89e1-97bb31de14fc) · [Owner replacement scope](https://app.plane.so/symphony-development/browse/VAW-39#comment-e316ed56-9fb5-48b1-93c8-ca3a2d9ea01a)

Read-only observations completed at 15:06:40Z for Onderwys and 15:06:46Z for Vakansie on 2026-11-27. The existing staging observer and authenticated provider reads passed. Certified application HEAD is `7402e775c952086493a4b38b08888c3d6c461e57`, tree `9f7cb3773889b3fa92d033209690cfd079111907`. Installed private executable hashes match the accepted `bfba77f64fe629dc98565506f7bda997aabf1bc8` replacement bundle. The original ordinary approval is `0eec8e711624975f24326332538e07f298e6c31e5858a755175ebf3a3209d757`, allocation `vaw-39-replacement.fCsSQr`. Policy `vaw-39-test-1` digest is `0f3b4755de6c308ab9c12e0da2693988c44ac9adf4b718e7965aa8fc7c395808`.

## Reconciliation

| Effect | Expected | Observed | Evidence | Proposed action |
|---|---|---|---|---|
| Draft | One exact approved draft with category 646 | VERIFIED_PRESENT. Draft 116552, category [646], child 646 under 633 | Certified WordPress scoped inventory and exact draft verification of article, SEO and provenance | Adopt existing draft |
| Featured image | One attached image with approved original SHA-256 | VERIFIED_PRESENT. 116553 attached to 116552, SHA-256 `364478e23436420b95b6c0e24d0ae9872e235dc3ec6fbdce0e6a990928f7a525` | Certified inventory and original-image read-back, with ambiguity rejected | Adopt existing attachment |
| ACF CTA | Exact approved promotion | VERIFIED_ABSENT. Certified read probe returned `present:false, verified:false` | Literal read result captured before composing the public observation | Authorize one missing CTA write, or adopt if newly verified under a refreshed decision |
| Teams | One matching card with draft edit link | VERIFIED_ABSENT. Zero matching cards, D1 pending and no notification intent in the captured history | Certified scoped paginated card reader and D1 snapshot | Authorize one send after verified CTA, with unknown delivery held |
| Archive | Same READY folder moved to approved archive lane | VERIFIED_ABSENT. `01LCOY4GX3U3GJZ2YIYJAIE7P7DR5SJEGX` still under its READY parent, zero matching archive folders | Scoped folder and archive lane reads | Authorize conditional same-ID move after prior effects |
| RAW and READY | Original sources and immutable packages | VERIFIED_PRESENT. All four original IDs/hashes and five prepared artifacts per job matched | Item-ID byte downloads, manifest/marker checks and matching producer journal | Preserve exact bytes and identities |
| Vakansie | Qualified peer with no handoff | VERIFIED_PRESENT for READY. VERIFIED_ABSENT for dispatch claim, draft, card and archive. Child 581 under 630 | Recovery snapshot and scoped WordPress, Teams and Graph reads | Existing singleton handoff only after Onderwys terminal verification |

The dispatch snapshot was read with `readDispatchRecoverySnapshot()` against SQLite opened read-only and query-only. Onderwys snapshot SHA-256 `bb33a6d7784164862828435c83e3c9bef0470c9d174d4844b410d70856f9fdc1`. Manifest `e56192db4554d75943c4efcbd8ac98f93836a4ec6e7e240eecf1f2046bdb03f8`. Immutable journal `39068fad90c446ea03c1ad6d62ba91b85a724d404e94b7d59cf3a996157cdfed`. Vakansie snapshot `ab824321c72962220740590d6497e587086cc6d0b0cdc62fbe88f5ce6cf7e213`. Readback evidence SHA-256 `38d230ceaafd6dd5eb6676180b34221b474a9ccd949958857556a626a0b90ff3`. Full snapshots and provider readback stay private on the workstation.

The claim records attempt `vaw39-handoff-onderwys-7de112cf-e826-4f12-9ee0-2925f30128a2`. The lock remains in place. Digest `9d9b7cb57cd3158fd58edc4d482efc363e8c92ac37262e06bf418d371b7aff32`. PID 323336 no longer matches its recorded boot/start identity. There was no recovery mutex. D1 shows `media_complete`, one attempt, null lease, retry-after `14:50:26.894Z`, pending promotion and notification, and no processed row. The writer check establishes local process exit independently of expiry. Recheck identity and provider settlement before any release.

The deadline was `14:45:22.989Z`. D1 recorded the wrapped admission failure at `14:45:26Z`. The wrapper in `dispatch-wordpress-teams.ts:287–310` runs the guard before the mutation request. The exact guard cause was not retained. Expiry is consistent with the timing. The evidence does not distinguish expiry from another admission rejection.

## Proposed composition and execution gate

The existing normal runner checks for zero drafts and cannot resume this claim. The older signed routed continuation requires a different prior-effect set and signed authority. Keep the original serialized claim approval and producer provenance. The prototype composes the certified stopped-owner release and dispatch recovery primitives around a separate, expiring continuation decision. It requires exact observations and both snapshots before release, rechecks authority inside release and recovery, and permits only observed missing changes. It has no operational entry point or grant loader. A subsequent reviewed private caller must supply the original routed staging, policy, intake and journal dependencies plus the authenticated continuation decision and read-only observations. Do not use the prototype with a stub authority in staging.

The proposed decision is one fixed 20-minute attempt, subject to credential validity, with existing per-request timeouts. A separate owner decision must bind the exact original approval, claim, snapshots, stopped lock, manifest, route/policy, allocation, provider identities and only the observed missing effects: promotion, Teams and archive. If an observation changes, require a refreshed decision. The original authorization and journals remain unchanged.

After private caller verification and independent acceptance, perform fresh exact-scope checks, release only the approved stopped owner using the existing helper, resume Onderwys by adopting the draft and media, and verify its terminal provider state. Then run the existing Vakansie singleton, verify both jobs, run authorized terminal replay, and recheck all RAW identities and historical exclusion. No live recovery was run in this review.

## Additional immutable evidence

| Record | SHA-256 |
|---|---|
| Initial PASS payload | `19354fb45111f1388558ad71db7465a98e443627672e9e192ff0af5de2a8b501` |
| Final PASS payload | `b97abbf09f03d0d70c9a7d3c4f3ec4d21e285b7934a19f781c846c1aa4858528` |
| Onderwys pinned route decision | `9ba485272572ab6fbe6c757adbca179533438633b4c4a3d822a9e097873dcb77` |
| Vakansie pinned route decision | `d7e4d6b4e34ef6ad813396ca25de87c4c04eaf95d21b6c7b25704a89b6730eeb` |
| Vakansie manifest | `6c19e1412599428d43abc9116124026dbc0831a76f49a0028030b43f29c0809f` |
| Vakansie producer journal | `dcbe75576277aebd52023f37f1cc47d9f9d6764044e5d96210d406c9d5dfc585` |

## Reproduce the offline checks

Run with Node 24.14.1. The existing certified suites ran from certified HEAD with the original fixture.

```sh
npm run test:offline -- test/dispatch-recovery.node.spec.ts test/pinned-route-recovery.node.spec.ts test/dispatch-session.node.spec.ts test/dispatch-wordpress-teams.node.spec.ts test/routed-staging.node.spec.ts
```

Observed exit 0, 151 tests in five suites.

To run the private fixture, use a detached certified checkout with dependencies available. Copy the two files into `test/support`. In that isolated checkout only, make the existing fixture's synthetic setup SHA equal its synthetic execution SHA. This matches the accepted supervised source pin and leaves fixture authority comparisons and application guards intact.

```sh
cp "$PRIVATE_REVIEW_BUNDLE"/continuation.mjs "$PRIVATE_REVIEW_BUNDLE"/continuation.node.spec.ts test/support/
sed -i "s/sourceSha: 'a'.repeat(40)/sourceSha: 'b'.repeat(40)/" test/support/pinned-route-fixture.ts
npm run test:offline -- test/support/continuation.node.spec.ts
```

The test invokes the actual dispatcher and stop-owner lock code against fresh workerd D1 and synthetic providers. It creates the fixture lock through the certified ownership helper in a child process and verifies process termination before recovery. It models no CTA, a previously applied CTA, and a previously present correct card. It checks no second draft or media request, archive and terminal replay, peer independence, failed lock/snapshot/authority/expiry guards, ambiguous or conflicting CTA, provider identity or byte drift, and interruption after the simulated CTA write. The existing lock suite separately tests concurrent owners and live-writer denial. The fixture does not certify staging authentication, the historical stop cause, or the proposed production of an ordinary continuation authority record.

Final focused run exited 0 with 14 tests in 61.00 seconds. The fixture uses a 30-second per-test timeout, matching the certified pinned-route suite. Diagnostic runs before the final fixture exposed setup-SHA mismatch and fixture timeouts. No production timeout was changed.

- Continuation source SHA-256 `b76973cb8247fea7084d09e1c9cadd498fff01009aa221f8172736884bcb1782`
- Focused fixture SHA-256 `bdc625d69f04e357d20a4d6fd543aa6e28d8e37493aef246434071570306576a`

The next independent decision is whether to accept the tested core composition and authorize review of the exact operational caller and ordinary decision record. This commit does not release a real writer or authorize provider effects.

## Execution-attempt transitions

The grant moves from ISSUED to ACTIVE when its scope and fixed window validate. Human confirmation and a durable write-once receipt move ACTIVE to CONSUMED. Withdrawal or expiry before consumption terminates the grant as WITHDRAWN or EXPIRED. CONSUMED is terminal even if worker startup fails.

- **Start → CONFIRMED.** Exact TTY confirmation under the pinned, active grant writes the private receipt. A refused or failed confirmation leaves execution unstarted. An ambiguous receipt write must be reconciled as potentially consumed before any further action.
- **CONFIRMED → PREFLIGHTED.** The worker verifies receipt, source, authority and allocation, then reads staging and verifies the package, routes and provider state. The receipt and existing PASS evidence identify the admission. Preflight never releases ownership. Any mismatch or inconclusive read holds the attempt.
- **PREFLIGHTED → STOPPED_OWNER_RECONCILED.** The certified release helper's reconciliation callback compares stopped writer, claim, lock, both snapshots and live effects under current authority and the 15-minute reserve. The existing release mutex and rechecked evidence identify the reconciliation. Any mismatch or uncertain settlement holds ownership and the attempt.
- **STOPPED_OWNER_RECONCILED → OLD_OWNER_RELEASED.** The certified helper must return success after releasing the exact stopped lock. The lock and mutex filesystem state supply evidence. If release fails or its outcome is unclear, hold and inspect both before any new attempt.
- **OLD_OWNER_RELEASED → NEW_OWNER_ACQUIRED.** Current authority and exclusive singleton ownership admit the callback under the new lock. A competing owner or failed acquisition holds the attempt. An ambiguous acquisition requires lock reconciliation.
- **NEW_OWNER_ACQUIRED → EFFECTS_IN_PROGRESS.** The dispatcher matches the original approval and recovered checkpoint to the authorized attempt, rechecks peer and provider evidence, then adopts existing effects or executes permitted missing effects. Certified D1 events and intents record progress. Conflicts or uncertain writes hold the attempt and preserve the outstanding intent.
- **EFFECTS_IN_PROGRESS → AWAITING_EDITOR.** The sole recovered result must be archived with required provider effects verified and terminal D1 evidence for the existing unpublished draft. Any failure or uncertain readback holds instead. Publication requires separate human action.
- **Any nonterminal attempt state → HELD.** STOP, expiry, withdrawn authority, scope drift, ownership conflicts and uncertain provider effects stop further writes. Preserve the receipt, applicable locks and mutex, and existing D1 checkpoint and intents. HELD is terminal for the attempt. A later write requires fresh reconciliation and a separately authorized attempt. Never reuse the consumed receipt or automatically retry or roll back an uncertain effect.

AWAITING_EDITOR is terminal for this attempt. These states describe existing evidence and require no new table.
