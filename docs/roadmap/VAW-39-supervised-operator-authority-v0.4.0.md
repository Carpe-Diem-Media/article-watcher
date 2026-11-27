# VAW-39 supervised operator authority v0.4.0

The owner selected Option B for supervised staging. A recorded Plane or direct owner decision authorizes the exact approved scope. [Plane decision](https://app.plane.so/symphony-development/browse/VAW-39#comment-a05f1da0-fba1-4be5-bd9a-2e0da1fa83d8)

Select `supervised-v0.4.0` explicitly. The v0.1.0 execution, v0.2.0 WordPress and v0.3.0 handoff authority documents remain applicable to their existing signed modes. For this explicit supervised mode, v0.4.0 supersedes their requirements for multiple role signatures, signed withdrawal snapshots, per-operation human decisions and the aggregate 60-second observation window. An invalid signed-mode request stays denied.

The trusted operator records the decision source, owner, reference and time in a private approval file. The reviewed invocation pins the exact file digest, executing source, private binding digest, isolated D1 allocation, operator, reviewed policy revision and digests, original source identities and hashes, both job namespaces, WordPress staging site and Teams destination. Replacing or removing the approval, creating the private `STOP` marker, or changing the approved scope stops admission. A changed approval requires review of the new binding.

Use the existing policy lifecycle and initial null active pointer. A revoked or mismatched policy stops further mutation. Recheck scoped provider facts at processing boundaries and after delays or material changes. Existing bounded operation timeouts, exclusive claims, journal evidence, immutable pins and RAW originals, create-only READY artifacts and marker-last release continue to apply. Use the existing draft-only dispatch and hold uncertain effects for disposition.

The TEST authorization covers deterministic preparation, category pinning and draft release for the two approved jobs. Record that release as owner-authorized automation. Human editorial review remains required before publication. No publication authority is granted. Live execution requires independent certification and verification of the private operator binding. Gate B remains closed.

## Private invocation

Use the existing Node 24 operator entry point with a reviewed private binding module. Keep the module and owner record outside the application checkout. The module exports `openSupervisedBinding({ approval, record, assertCurrent })` and returns the scoped transports, verified current staging observations, the existing isolated database handle and identity, the three existing private evidence directories and a close function. The launcher verifies the checked-out Git identity and reads the reviewed policy blob from Git. The staging module must enforce the exact private connection allowlists and honor the current-approval callback before a provider request.

```sh
node --env-file="<existing staging.env>" scripts/external-e2e.mjs --supervised-v0.4.0 <stage> <private-module> <private-approval> <approved-sha256> <allocation-id>
```

Use `policy`, `initial`, `prepare`, `ready` and `handoff` as separate stages. Append the exact company and job for `prepare`. For `handoff`, append the exact company, job, unique attempt ID and deadline in Unix milliseconds. A blocked or uncertain stage requires inspection of its existing journal and provider state before any new attempt.

## Proposed interrupted-handoff amendment, pending owner approval

The text above is the certified v0.4.0 authority. This proposed addendum applies only to private supervised interrupted-handoff recovery. Option B establishes ordinary exact-scope approval for the initial supervised draft-only workflow. It explicitly leaves recovery authorization separate. A Master Gate technical review can accept source for consideration. It cannot authorize operational recovery. The original approvals for the trial, replacement job and upload diagnosis do not authorize this continuation. [Option B decision](https://app.plane.so/symphony-development/browse/VAW-39#comment-a05f1da0-fba1-4be5-bd9a-2e0da1fa83d8) · [Technical completion release](https://app.plane.so/symphony-development/browse/VAW-39#comment-f36df16c-af95-4eb3-b33b-9a8d73753745)

A separate authenticated owner decision must authorize the exact original claim, stopped-writer identity and lock, existing draft and media, verified missing effects, namespace, allocation, reviewed application and private code, approved staging environment and CA fingerprints, and the current human operator and OS identity. The trusted operator manually verifies the exact Plane author, decision, scope and time and pins the reference and grant digest. The launcher checks the private file and observed scope. It does not authenticate Plane. An exact TTY confirmation and private write-once receipt precede the provider-capable worker. The worker reloads the same grant and receipt, confirms source and operator identity, and checks startup trust before it reaches the binding.

For the interrupted Onderwys TEST, the proposal is to adopt the exact existing draft and attachment and permit only approved missing promotion, Teams notification, and same-ID archival after prerequisite verification. Unclear or conflicting delivery or ownership remains held. Vakansie and read-only replay require their own applicable authority. Production activation, scheduling, publishing, destructive cleanup, duplicate draft and image creation, and historical migration remain outside scope.

- **Issued → Active.** The verified owner decision is recorded in a protected digest-pinned grant. Inside its fixed 20-minute window, the matched human accepts the exact scope using TTY input and the launcher commits the receipt. Current scope, approved source and startup trust, scanner exclusion, and absence of STOP or WITHDRAWN are required. No provider access precedes confirmation. The existing stopped lock remains until certified reconciliation and at least 15 minutes of remaining reserve. This reserve is an admission condition, not a completion guarantee.
- **Issued → Withdrawn.** Removal of the current decision or creation of STOP or WITHDRAWN blocks activation. Keep the grant and ambiguity evidence. Withdrawal is terminal for that authority.
- **Issued → Expired.** The fixed deadline prevents activation. There is no automatic renewal.
- **Active → Consumed.** The write-once receipt consumes the invocation opportunity for the exact stopped lock in the trusted receipt directory. Certified dispatch and its compare-and-swap checkpoints control execution. Verified terminal state releases the new lock under the existing contract. An interrupted attempt retains applicable lock or recovery-mutex evidence and requires fresh reconciliation and separate authority.
- **Active → Withdrawn.** STOP, WITHDRAWN, revoked scope or changed approval bytes deny further guarded actions. Preserve the receipt, ownership and any uncertain effect. Withdrawal cannot establish provider settlement.
- **Active → Expired.** After the deadline, all further guarded writes stop. Expiry cannot establish that a writer stopped. Preserve evidence and require reconciliation before any later attempt.

Consumed, withdrawn and expired are terminal for that grant. An authorized later grant cannot reuse the same receipt to turn an interrupted attempt into a retry. Preserve the previous v0.1.0 through v0.3.0 texts and signed-mode boundaries. This addendum needs independent review and a separate owner recovery decision before operational use.
