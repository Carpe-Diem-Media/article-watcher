# VAW-53 standing staging trial

## Proposed owner decision

Approve one staffed invocation by the operator named in the protected record, during one explicitly approved UTC window. Nominate `onderwys-test-1` and `vakansie-test-2`, subject to independent verification of the selected TEST locations and routing policy. The historical child and parent pairs are 646/633 and 581/630. Obtain current taxonomy readback before using either pair.

Limit admission to three eligible jobs overall and at most two per company. Pin the exact SharePoint tenant, site, drive, promotional root, company folders, RAW, READY and archive lanes, and transfer origins. Use one verified staging WordPress REST endpoint with pinned backend and uploads fingerprints, one Teams workflow with pinned credential reference, webhook digest, team and channel, and fresh isolated D1.

The intake grant permits scoped discovery, original readback, qualification and conditional READY artifact creation with the release marker written last. The separate handoff grant permits draft and media creation, featured attachment, promotional CTA handling, one Teams notification per job, and conditional same-ID READY archive. Publication, RAW writes, provisioning, scheduled scanning, production and existing-state migration are outside the trial.

The owner may withdraw the whole decision or either company's intake or handoff grant. Expiry and a STOP marker also stop authorized work. Require separately authorized reconciliation after an uncertain provider effect. This proposal requires an explicit owner decision and independent release before any real preflight or write invocation. Gate B remains closed.

## Protected configuration and procedure

Use the [StandingApproval type](../../src/standing-approval.ts) as the record schema. The [fixture record](../../test/standing-approval.node.spec.ts) shows every field, including the intake payload and its canonical JSON SHA-256 digest. Replace all fixture data in a private copy. Use millisecond UTC timestamps for the run and grant windows. The run record's digest must come through the trusted owner decision handoff. An operator hashing their own record does not establish owner authorization.

1. Verify staging isolation, scanner exclusion, current SharePoint namespace and transfer permissions, current child and parent terms, draft and media capabilities, Teams workflow scope and a fresh physical D1 allocation. Obtain the source SHA, policy pins, private binding digest, database identity and private evidence directory scope for the approved run. Keep secrets in the existing protected staging environment.
2. Keep the record at mode `0600` in an operator-owned `0700` directory. Keep the reviewed private `.mjs` binding at mode `0600` outside the checkout. Export `openStandingBinding({ record, assertCurrent })` and return the existing supervised transports, the discovery reader without a second company list, `readCandidate`, `databaseId`, and `close`. The binding must verify actual connection identities and call `assertCurrent` before provider requests. The launcher pins the entry module bytes. Any private module dependencies must be covered by the binding review.
3. After explicit release, run `node --env-file="$HOME/.config/article-watcher/staging.env" scripts/external-e2e.mjs --standing-staging-v1 ABS_BINDING ABS_RECORD OWNER_RECORD_SHA256 DATABASE_ID` in the approved clean Node 24 checkout. Preserve the private admission file, PASS files, producer checkpoints, dispatch journals and D1 across restarts.
4. Create `STOP` or `WITHDRAWN` beside the record to stop the run. Create `INTAKE-<sha256(company-slug)>` or `HANDOFF-<sha256(company-slug)>` to withdraw a company grant. Preserve the markers and evidence. After an interruption, verify the original process is gone and reconcile any uncertain effects before clearing a stale `standing.lock` directory under the applicable release.

The existing binding contract supplies provider transports. A reviewed private standing binding still needs to supply scoped candidate readback, verified existing READY folder identity and original bytes. Live permissions, destination identity, the actual private module and the staging allocation require evidence before release.
