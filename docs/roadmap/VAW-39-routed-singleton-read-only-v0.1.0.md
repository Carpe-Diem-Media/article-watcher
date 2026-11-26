# VAW-39 supervised routed singleton amendment v0.1.0

Master Gate released this offline slice in the VAW-39 description after reviewing qualification evidence e11fe52c-51d7-49ac-ad8e-f942f68b31ea. It is based on certified main f31b5b563175a00956ca9ef0b1e4fcf9c80d62f5 and tree 7439ee406576f73ee1584429f614d8b214639896. The VAW-36 owner decisions and VAW-28, VAW-34/35, VAW-44/45/46 and VAW-50 contracts still govern their existing paths. The historical automatic authorization remains limited to the certified fictional pair.

## Read-only composition and trust

A reviewed host pins its exact executing source SHA, isolated local D1 allocation and Ed25519 public keys outside submitted data. The host supplies the current receipt-withdrawal check and scoped readers. Public keys for the roles below must be distinct. Proof inputs cannot name their own keys, override the clock or supply executable readers. The library provides no credential loader or CLI command for routed execution. A future private wrapper must be reviewed before actual read access.

Each new receipt carries a versioned kind, exact source SHA, D1 identity, UTC millisecond issuance and expiration, and an exact subject. The payload is canonical JSON under the existing routing canonicalizer. The verifier checks the original UTF-8 bytes, canonical signature encoding, the configured role, exact subject, validity and withdrawal. Unknown kinds and noncanonical data fail closed. The following purposes use the prefix `article-watcher-routed-` and suffix `-v1`.

- `setup`, owner. The exact setup and route digests bind company, job, original identities, revision, destination, sponsored profile and route-aware-v2 mode.
- `campaign`, source authority. Required only for a campaign route. It binds the exact setup and route plus campaign ID. Core intake also verifies the independent source observation and recorded campaign binding.
- `policyApproval`, policy reviewer, and `policyActivation`, policy operator. They bind the exact site and policy identity. Activation evidence additionally binds the approval digest and active fence. These receipts attest decisions made through independently approved authority. They cannot activate or change policy through the qualifier.
- `observation`, evidence observer. Binds the exact job to independently verified provider identity, permissions, isolation and scanner-exclusion evidence references. The observation must be current and at most 60 seconds old. The trusted host must authenticate the evidence sources before issuing or accepting the receipt. An arbitrary reference or credential does not establish permission.
- `qualification`, independent reviewer. Binds exactly two distinct approved singleton setups and their observation receipt digests. Folder and original identities must not overlap. The qualifier independently rechecks current intake, policy eligibility and taxonomy through the certified routing core.
- `editor`, independent human approval. Binds the exact setup, route and candidate decision including the candidate and report hashes.
- `producer`, independent producer. Binds the complete checkpoint, editorial receipt digest, manifest byte and contract digests, durable READY row digest and CTA digest. The editor decision must have been current at production. Final preflight checks the current producer proof and the independent journal.
- `ready`, independent reviewer. Attests both exact READY packages, their package identities and the common qualification receipt. The verifier independently checks the durable rows, pins, exact inventories, artifact bytes, RAW originals and current routes. The reviewer signs after observing both packages. A signed assertion alone cannot substitute for full common final preflight.
- `historical`, independent reviewer. A current read-only verification receipt binds an accepted terminal read-back digest to exact prior qualification and READY evidence. It grants no replay or recovery effects.

## Lifecycle

1. Initial qualification checks both proposed jobs before preparation. Missing READY packages are expected here.
2. Preparation and approval are separate operations. This amendment provides no routed staging preparation grant or writer. Future approval must explicitly cover preparation, exact source and editor.
3. After both packages have independently reached READY, run final preflight for both. Missing, changed or ambiguous pins, journals, folders or artifacts return BLOCKED. Existing manifest v2 verification recomputes the canonical journey contract and checks the marker, artifacts, RAW bytes and CTA.
4. A subsequent singleton read recheck uses the same signed final pair evidence and rechecks the selected job only. A prior peer archive does not invalidate the selected job solely because the peer has left READY. The recheck is diagnostic. Future dispatch must also independently authenticate the recorded common PASS and a separate current exact-job execution receipt and operation grants. The common record never authorizes an effect.
5. Recovery remains separate. A future versioned recovery authority must bind the original and intervening attempts, stopped owner, fresh provider read-back, settled effects and each permitted remaining effect. Historical verification authenticates evidence only. WordPress category reads cannot revert an editor-owned post-handoff change.

The read-only composition has no WordPress, Teams or Graph mutation methods. Its execution entry denies before inspecting media, so a featured-image waiver does not change the outcome. It cannot pin or release a package, acquire a route writer, change policy, publish, archive, or perform recovery. The VAW-38 dispatcher remains singleton for v2 and the legacy entry points reject routed setup mode before invoking write composition.

## WordPress and next provider proof

Use only fixed read queries through an independently pinned HTTPS Novamira client. Observe both taxonomy tuples, including empty terms and the parent's own parent ID. Exact-key draft discovery must surface conflicts across manifest digests and retain exact category and content evidence. A featured slot read alone cannot establish settled source-media absence.

The checked-in Article Watcher caller has no Novamira release pin. A workstation copy identifies itself as 1.12.15 and exposes a general PHP execution ability marked destructive and non-idempotent. This cannot establish the staging release or its writer and hook boundaries. Before proposing write code, obtain the authorized source revision and review competing REST, editor, scanner, PHP and hook paths. Prove exact scoped draft and upload admission and conditional attach without replacement. Any residual database/filesystem partial effect must have durable pending evidence that blocks retry until reconciled. This release adds no provider-side code, locks, tables or infrastructure.
