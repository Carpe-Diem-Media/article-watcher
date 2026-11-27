# VAW-39 P1 private binding review

The corrected candidate is `7d444b6ad7ff1943698dbb43ef62e7f4bb261d0d`. This directory contains byte-for-byte copies of the private binding and its three pinned helpers for source review. Use the executable module in the workstation operator directory, where its relative paths resolve. The sources reference credentials at runtime. They contain no credential values.

`evidence.json` records source digests, exact YAML provenance, the two policy tuples and approval provenance. The operator retains the exact runtime approval record on the workstation. The published evidence records its digest and approved job scope. The candidate’s `STOP` denied admission during offline verification. The approval belongs to the candidate SHA and cannot admit a later main SHA.

The assembly uses the existing isolated D1 allocation, SharePoint and Teams scope, and loopback Novamira connection. The preparation mutation phase reads the current scanner disable flag, confirms a loopback listener and checks the authenticated staging instance, both fingerprints, disabled cron and outbound routes. It reuses the existing bounded observation path. Full ACF and permission qualification remains at stage entry. The application checks the exact hierarchy and active producer ownership before issuing each mutation.

## Invocation after independent certification

Use the certified main checkout, the private binding in the parent directory and a new copy of the private approval record bound to the exact certified main SHA in the record and both job setups. The source SHA and final approval digest are determined after certification. The binding digest and reviewed YAML identity remain those in the evidence. Keep the candidate review record stopped.

```sh
node --env-file="<existing staging.env>" scripts/external-e2e.mjs --supervised-v0.4.0 <stage> <absolute supervised-binding.mjs> <absolute approved-main approval.json> <approved-main approval SHA-256> <existing isolated allocation ID>
```

Run stages separately in this order.

1. `policy` and `initial` for the pair.
2. `prepare onderwys-test-1 vaw-39-onderwys-test-001`, then `prepare vakansie-test-2 vaw-39-vakansie-test-002`, using those two scope arguments after the allocation ID.
3. `ready` for the pair.
4. `handoff` for Onderwys, then for Vakansie, with the same exact company and job arguments plus a unique attempt ID and deadline in Unix milliseconds. Each handoff verifies the peer disposition through the existing gates.

Only offline source, policy, approval and STOP checks ran. Fresh live provider observations are still required under the reviewed invocation. Master Gate has not independently verified this binding.
