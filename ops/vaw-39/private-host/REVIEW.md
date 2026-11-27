# VAW-39 private routed operator review

The operator composition uses certified main `7a302831b541de0b523205bff1ece858fa88dcbe`, tree `e01127648d6fa5e4a359ae1a0122afb26c924907`. The operational implementation release covers review and offline validation. The existing owner decision authorizes the supervised trial after the binding review and exact current grants. [Master Gate release](https://app.plane.so/symphony-development/browse/VAW-39#comment-7c407bdb-d744-490b-8ddd-479031a57587) · [Owner decision](https://app.plane.so/symphony-development/browse/VAW-39#comment-9406c8a9-951d-4ff5-8d35-8adfad3c81f8)

## Policy provenance

- Commit `d4c3e2fbc7ace6d3b7be6c7af5644b30132eb9ca`, path `ops/vaw-39/test-routing-policy.yaml`.
- Raw YAML SHA-256 `9f0030ad30f41ceeb708057a2461a857eae54bb3f1c96eb5ae2a99c03f92191e`. Canonical policy digest `0f3b4755de6c308ab9c12e0da2693988c44ac9adf4b718e7965aa8fc7c395808`.
- Policy `vaw-39-test-pair`, revision `vaw-39-test-1`, site key `voelgoed-staging`, provider environment `staging`. The exact HTTPS endpoint and both fingerprints are in the policy.
- `onderwys-test-1/vaw-39-onderwys-test-001` resolves to category `aanlyn-onderwys` term 646 with parent `leefstyl` term 633. The parent has parent ID 0 and hierarchy eligibility.
- `vakansie-test-2/vaw-39-vakansie-test-002` resolves to category `vakansie-vennoot` term 581 with parent `vennote` term 630. The parent has parent ID 0 and hierarchy eligibility.

The policy and private-host review source are on an isolated branch in the existing private repository. Policy source is submitted for independent review.

## Host and policy actions

`test-pair-operator.mjs` verifies the certified source, the recorded SharePoint identities, the staging fingerprints, the existing workflow fingerprint, both RAW inventories and the local byte hashes. It pins the existing trial allocation, PASS, producer journal and dispatch directories. For each selected job, `routed-host.mjs` binds the actual RAW identities, revisions and bytes to signed intake evidence, then uses the certified taxonomy reader and policy lifecycle. `routed-providers.mjs` confines Graph to the approved site and drive, create-only writes to the selected READY job folder, and archive moves to its archive lane. It uses the pinned localhost Novamira endpoint and the approved Teams channel and workflow. Provider-issued transfer URLs stay in memory and use the reviewed origins without Graph headers.

The four grant subjects use the same scope, revision, canonical digest and reviewed Git commit, path and raw YAML digest. The operator supplies each actual actor and decision reference through reviewed custody. The host verifies these exact subjects against the lifecycle request.

- `draft` uses operation ID `vaw-39-test-draft-1` and the policy operator role.
- `validate` uses operation ID `vaw-39-test-validate-1` and the policy operator role.
- `approve` uses operation ID `vaw-39-test-approve-1` and the independent policy reviewer role.
- `activate` uses operation ID `vaw-39-test-activate-1` and the policy operator role. The expected pointer is `null`. The adapter checks the activation and prior approval in one signed snapshot.

The exact intake candidates remain in the private operator directory. The accompanying offline log supplies their source revision, RAW hashes and candidate digest for review. Actual intake decision references and provider transfer origins are independently reviewed inputs to the live host.

## Role custody

The Owner entry below records the authority already given for the trial. The exact receipt signers and key fingerprints still need independent custody evidence. The historical pilot key may be used only for the offline denial test.

- **Owner:** business authority from the linked Plane decision. Exact setup, preparation and handoff signing custody unverified.
- **Source:** independent current intake approval for the exact source and namespace. Custodian and decision unverified.
- **Policy reviewer:** exact reviewed YAML and policy approval grant. Custodian and grant unverified.
- **Policy operator:** current draft, validation and activation grants. Custodian and grants unverified.
- **Observer:** authenticated provider observation, including the nonce, principal, response digest and site. Custodian and read attestation unverified.
- **Reviewer:** independent host review, PASS, peer disposition, effect grants and current withdrawal snapshot. Custodian and signed snapshot unverified.
- **Editor:** authenticated human decision per prepared candidate. Custodian and candidate decisions pending.
- **Producer:** exact journal and completion signatures. Custodian and signer binding unverified.
- **Acceptance:** distinct acceptance key held by the approved operator host. Custodian and key binding unverified.

## Authority inputs and invocation

Load trusted keys from independently reviewed custody outside submitted proof. The reviewed host grant binds the bundle commit, policy provenance, exact site and allocation, both intake and setup bindings, provider connection identity, grant subjects, operator and principal, and the pinned key fingerprints. The signed grant and withdrawal snapshot use canonical JSON. The verifier checks Ed25519 signatures, exact source and allocation, purpose, role, full subject and validity timestamps. It reads current and withdrawn receipt digests together. Withdrawals take precedence. The process rejects an older or conflicting snapshot and one that drops a previously observed withdrawal.

For file custody, `authorityFiles` reads `withdrawal-snapshot.json` and `grant-<SHA-256(canonicalJson({purpose,claim}))>.json` in the reviewed private directory. Deliver the latest snapshot from the independent reviewer. The live observer has to provide current signed proofs for the requested WordPress observation. The reviewer adds each newly sealed PASS acceptance digest to the current snapshot before a stage relies on that PASS.

`openPrivateRoutedHost(trust)` opens the exact allocation only after the required custody, proof and source checks. The caller can invoke `policyAction` individually, use `preview` for exact route decisions, then pass the two separately signed admissions to `bind`. The returned methods call the certified qualification, preparation, final READY and handoff compositions individually. The operator supplies the actual human decision callback and independently signed editor and producer proofs to preparation. Current owner and reviewer execution receipts remain part of the certified handoff request.

## Offline evidence

From the private installation, run Node 24 on `verify-routed-host.offline.mjs` as a file. The supplied log records policy and intake readback, the empty existing trial DB, missing custody and snapshot rejection, withdrawal precedence, mismatched allocation and job rejection, and zero provider calls. The withdrawal and scope tests exercise the predicates after signature verification would succeed. A positive signed-host invocation and live transport verification require the reviewed role bindings and current receipts.

The repository main and provider state are unchanged. Gate B remains closed.
