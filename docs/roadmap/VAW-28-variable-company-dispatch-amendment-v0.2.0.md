# VAW-28 variable-company dispatch amendment v0.2.0

Status **Proposed for independent review and owner approval**.

This amendment proposes a new scope for routed batches under `supervised-v0.5.0`. The v0.1.0 contract continues to govern its signed two-company pilot, and the existing VAW-39 v0.4.0 decision authorizes only its named two jobs on its pinned commit and private binding. Adoption requires a separate owner decision before execution on the new source.

## Approval and registration

A batch contains 1 to 12 explicitly approved jobs. The operator entry point rejects an empty, oversized or malformed approval before connecting providers. The owner pins the exact job list, operator, commit, binding, isolated database, source identities and hashes, policy revision, and staging destinations. Finding a folder does not grant intake authority.

A job is identified by its company slug and local job ID together. Different companies may use the same local job ID. Multiple jobs for one company share the same approved namespace and category, with distinct job folders and source items. Each company uses a separate WordPress category on the shared installation. Shared categories require an explicit future owner amendment. The active route-aware policy supplies registered company mappings. An unregistered company and an existing company with an unauthorized job have separate dispositions. A job admitted to the approved scope still holds if its mapping or intake evidence fails. Routed configuration remains independent of the legacy D1 clients table.

## Qualification and execution

Initial qualification records a durable qualified or held outcome for each approved job. A qualified job can prepare its own article and selected image. READY qualification records a separate outcome for the same composite key, with the exact prepared package and producer evidence on success. Evidence slots bind the approval digest and job key. An unqualified job transitions to qualified or held. A qualified outcome permits only its next authorised stage. Repeating READY reports prior qualifications as timestamped historical evidence, and handoff still checks the current package before effects. A held outcome grants no permission to prepare or dispatch at that phase. Retain held evidence for the current approval. A changed approval requires a fresh reviewed binding and does not authorize reuse of prior effects.

Invalid authority, source or binding identity, database identity, shared policy or permissions, scanner exclusion, or staging isolation stops the batch. A missing route, invalid campaign or intake, category mismatch, job inventory drift, invalid article or image, invalid READY package, or job-specific WordPress mismatch holds that job. Other approved jobs continue while shared prerequisites remain valid. A preparation hold may also require the existing producer reconciliation procedure before any further attempt.

Qualification visits jobs sequentially. Distinct jobs can prepare and hand off concurrently. Handoff retains the existing exclusive dispatch ownership, current-authority checks and exact provider readback. Uncertain effects hold the affected attempt and require reconciliation under the existing authority. Terminal replay verifies the completed job without creating another provider effect. Publication and production activation require their separate authority.
