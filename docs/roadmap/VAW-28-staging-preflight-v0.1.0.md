# Two-company staging preflight

`preflightStagingPair(approvalBytes, authority, dependencies)` returns JSON-serializable evidence with `PASS` or `BLOCKED` and `WRITES_DISABLED`. A blocked company blocks the pair. Results contain scoped keys, observed RAW and READY IDs, parents and revisions, and guard codes. Provider errors, content, credentials and signed URLs stay out of the result. An unusually formatted folder revision is represented by its SHA-256.

The exact approval bytes contain two target entries. Each entry includes the trusted producer's `ReadySetup`, the three company folder IDs keyed by lane name, exact HTTPS origins approved for signed downloads, and the prepared file inventory. The inventory binds every name, item ID, eTag, size and SHA-256. Include the approved manifest digest, producer row digest and six-value CTA digest. The separate authority object supplies the owner's decision, operator and SHA-256 of the exact approval bytes. The injected authority checker authenticates the decision, editor/operator grants, scanner exclusion, staging isolation and private pilot D1 identity. A matching digest alone cannot authorize access. No real company mappings ship with this source.

The Graph binding supplies separately scoped read transports for files and Teams with independently verified tenant claims. Preflight uses GET, confines continuation links to the same Graph v1.0 collection, rejects duplicate IDs and bounds pagination. Metadata and content must agree before and after each read. An approved signed download can use a separate credential-free transport. Archive discovery rejects a same-name folder, case alias or the prepared ID in the archive company lane. A future archive adapter would need an exact same-ID move with `If-Match`; this preflight has no move capability. [Graph folder listing](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0) · [Graph item read](https://learn.microsoft.com/en-us/graph/api/driveitem-get?view=graph-rest-1.0) · [Graph item move](https://learn.microsoft.com/en-us/graph/api/driveitem-move?view=graph-rest-1.0)

Teams verifies the exact channel and whether bounded complete message enumeration is available with read access. This is a capability check for future card read-back. It neither proves delivery of a particular card nor authenticates a webhook. [Graph channel messages](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0)

`readStagingReadyRow` reads an already-open, isolated pilot D1. Supply the separately authenticated producer journal through `producer`. Missing rows, journals or incomplete Ready state block with `NOT_PREPARED`. The preflight verifies the exact reviewed package without creating D1 state or acquiring a dispatch claim. [D1 database binding](https://developers.cloudflare.com/d1/worker-api/d1-database/)

## WordPress compatibility decision

`readLoopbackWordPress` reuses the current fixed Novamira attestation and scoped draft lookup for the exact approved loopback endpoint. It checks the existing database/uploads fingerprints, ACF schema, category, capabilities and staging environment. Loopback evidence still yields `OWNER_WP_HTTPS_BINDING_DECISION_REQUIRED` because the dispatch contract requires HTTPS.

- Use a trusted HTTPS endpoint for the same staging installation, if the owner establishes one. The attestation must pin that endpoint and confirm the origin, database and uploads still resolve to the intended staging instance. A proxy can route to the wrong backend or expose an otherwise local site if configured incorrectly.
- Approve a contract amendment for exactly the current loopback origin, port and Novamira path. This avoids another installation. It requires explicit process-host isolation and re-attestation because loopback identifies a listener on the operator's machine rather than a certificate-authenticated site.

The entry point accepts injected, authenticated read capabilities. Run the CLI only with a reviewed, operator-owned local `.mjs` adapter that exports `dependencies` and optionally a credential-free `download` transport.

```sh
node scripts/external-e2e.mjs --preflight-two-company APPROVAL_JSON AUTHORITY_JSON READ_ADAPTER_MJS
```

The CLI loads no default staging credentials or D1. It emits one JSON result and exits 1 on a block. The adapter is executable local code and must supply the trusted read-only capabilities. Live adapter wiring still needs approved mappings and a WordPress compatibility decision. The synthetic runner retains its existing entry point and target guards. Preflight evidence is a snapshot and cannot authorize an execution attempt. Gate B remains closed.
