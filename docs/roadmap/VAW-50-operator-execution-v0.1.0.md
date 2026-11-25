# VAW-50 operator execution

VAW-50 adds five independently invoked operator stages for the two-company pilot. It wraps the existing compositions. It does not reimplement them. No stage runs another stage, no stage approves an editorial decision, and no stage contacts a provider unless the operator-owned wrapper supplies that provider. Gate B remains CLOSED. This document authorizes no live provider operation.

## Commands

Each command takes one credential-free config. Run from the repository root with Node 24:

```sh
node scripts/external-e2e.mjs --operator inventory /absolute/path/to/operator-config.json
node scripts/external-e2e.mjs --operator prepare /absolute/path/to/operator-config.json
node scripts/external-e2e.mjs --operator preflight /absolute/path/to/operator-config.json
node scripts/external-e2e.mjs --operator dispatch /absolute/path/to/operator-config.json
node scripts/external-e2e.mjs --operator verify /absolute/path/to/operator-config.json
```

A stage prints one JSON line and exits `0` only for `PASS`. Any other status exits `1`.

| Stage | Reads | Uses | Writes | Effect |
| --- | --- | --- | --- | --- |
| `inventory` | config, setups | none | nothing | none |
| `prepare` | config, setups, company grants | D1 (created), producer transports, human decision callback | D1 and READY packages through the existing trusted composition | RAW-to-READY only |
| `preflight` | config, exact approval bytes, preflight authority | `preflightStagingPair` through the wrapper's dependencies and an explicit download function | nothing (`WRITES_DISABLED`) | read-only |
| `dispatch` | config, approval, approval receipt, execution receipt, optional recovery maps | existing D1, dispatch providers | drafts, media, ACF, Teams card, archive move | provider effects |
| `verify` | config, approval, receipts, read-only receipt | existing D1, dispatch providers | no D1 rows and no provider state | terminal replay only; blocks unless every pair is terminal, and any attempted effect fails |

`inventory` validates only the configured company pair and its local destination bindings. It does not discover remote resources, contact a provider, open D1 or require a READY package. It returns `LOCAL_BINDING_VALID` for each company. `prepare` is the only stage that creates D1 state. Every later stage requires an existing private checkpoint.

## Config

`examples/vaw-50/operator-config.example.json` is a placeholder template. Its schema is strict. Unknown keys, relative paths, and a WordPress endpoint other than `https://localhost:10443/wp-json/mcp/novamira` are rejected. The config holds paths only. It has no field for a credential, token, webhook URL, or private key.

## Setups

`setups` is a JSON array of exactly two `ReadySetup` objects in the order `company-1`, `company-2`. Each job must be `e2e-20261123-company-N`. Each destination must use the configured endpoint and the same origin. Each setup must carry the configured `sourceSha`. A setup with a missing object fails with `SETUPS_INVALID`. Raw and ready folder IDs, their parents, the archive parent and every original file ID must be unique across both companies. A repeated ID fails with `CROSS_COMPANY_ALIAS`.

Before loading the wrapper for `preflight`, `dispatch` or `verify`, the operator compares both complete ordered setups in the signed approval with the configured pair. A mismatch in company, job, source, database, folders, category, endpoint or destination returns `APPROVAL_SETUP_MISMATCH` before the wrapper factory or stage providers run.

## Wrapper contract

The wrapper is operator-owned. It must live outside this repository, which the stage enforces. It exports `createOperatorProviders(context)`, where `context` contains `stage`, `config`, `setups` and the opened local `db`. The returned object may contain:

- `now()`: clock for authority checks. Defaults to `Date.now`.
- `keys`: public keys for `authority`, `editor`, `producer`, `approval`, `execution`, `evidence` and optionally `recovery`. Independence is enforced by the composition.
- `signCheckpoint(payload)`: signs producer checkpoints with the producer private key.
- `requestDecision(candidate)`: the human editorial callback. Without it, `prepare` returns `HUMAN_DECISION_CALLBACK_REQUIRED`.
- `producerTransport(setup)`: the scoped RAW and READY transport for one company.
- `dispatch`: `currentAuthority`, `graph`, `wordpressTeams`, `workflowSha256`.
- `preflight`: `dependencies` and `download`. `download` must be supplied explicitly. Without it, the stage returns `PREFLIGHT_TRANSPORT_REQUIRED` and does not fall back to `fetch`.

Each stage checks the key members it uses before doing any stage work, and a missing one returns `BLOCKED` with `PROVIDER_REQUIRED`. `prepare` opens D1 before the wrapper can supply providers, so the check runs after D1 is opened. Opening can create the local D1 directory, but no state is written before the check. Any other missing member blocks only the stage that needs it.

## Result

```json
{ "schema": "article-watcher-operator-result-v1", "stage": "prepare", "status": "PASS",
  "companies": [{ "company": "company-1", "status": "PREPARED", "manifestDigest": "…", "rowDigest": "…" }],
  "issues": [] }
```

- `BLOCKED`: configuration, stage authority, providers or wrapper location are missing or invalid. No stage work starts.
- `FAIL`: a company's composition rejected its input or effect. An entry rejected after a provider response was lost is reported as `FAIL` with `DISPATCH_ENTRY_REJECTED`. Recovery then follows the existing dispatch recovery procedure.
- `HELD`: the composition reported a held outcome.
- `PASS`: every company reached its stage result.

Results carry recognized uppercase codes, digests and company names only. Unknown provider errors use the stage's generic fallback. Error text, URLs, paths and secrets are not echoed.

## Verification gates

`verify` first requires every pair to be terminal: its job archived and its journey awaiting the editor. Otherwise it returns `BLOCKED` with `VERIFY_NOT_TERMINAL` before the composition runs, so no dispatch claim is written to D1. It authenticates the read-only receipt on every invocation before the first provider read, even while the execution authorization remains active. The stage wraps the dispatch authority so that any provider effect is refused and counted. A nonzero count fails the stage with `VERIFY_EFFECT_ATTEMPTED`. Terminal replay therefore cannot repeat a draft, media upload, promotion, card or archive move.

## Remaining runtime inputs

These remain outside the repository and are required before any live pilot:

- The approved approval artifact. It is assembled from the `prepare` digests, the CTA digests and the Teams credential references for each company.
- Signed grants, approval, execution, read-only and preflight authority receipts, signed by their independent keys.
- The operator wrapper with real key material supplied from approved storage, scoped transports and the human decision callback.
- Current authority providers and the preflight dependencies. These depend on the Gate B authority.

The offline operator suite runs inventory, preparation, signed preflight, dispatch and verification against one isolated Miniflare state and fictional provider transports. It checks that conflicting signed setup pairs stop before provider reads or dispatch claims, invalid read-only receipts stop before reads or effects, and unexpected provider text never appears in results. A CLI test imports an external fixture wrapper for a non-inventory stage and confirms that missing preflight dependencies fail closed. These tests do not contact live providers or establish production readiness.

Not included: a `releaseStoppedOwner` stage, hosted D1 compatibility, publication or scheduling, and production scanner activation. Recovery maps are accepted by `dispatch` and `verify` through the config, but no stage creates them.
