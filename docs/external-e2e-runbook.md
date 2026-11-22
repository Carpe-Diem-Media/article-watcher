# Supervised external article test

This runner imports one synthetic article as a staging draft. It uses the existing ADVERTENSIES SharePoint workflow, the existing Teams Workflows webhook and one private local D1 database. The legacy scanner and production client configuration are outside the runner.

## Read-only preflight

1. Verify the Article Watcher app's site write grant through Entra and use its existing credential from the approved secret store. Verify the deployed scanner still has `auto_scan_enabled=0` and skips directories in the ready lane. The runner writes its articles two levels below that lane under `synthetic/<jobId>`.
2. Bring the existing staging site on port 10059 online with its isolated database and uploads, cron disabled, and outbound integrations contained. Confirm the staging account and category are for this test. The runner reads both WordPress URLs, the environment type, a database fingerprint and an uploads fingerprint, capabilities, category and ACF field keys. Compare the fingerprints against the approved staging database and uploads. Confirm local-only egress behavior separately.
3. Inspect the existing `WP Draft Ready Alert` workflow and confirm the callback used by Article Watcher still targets ADVERTENSIES / automated-workflow. Verify who can remove the Flow bot's test card. Inject the existing callback and calculate the SHA-256 of its exact UTF-8 bytes in the approved secret environment, without printing the callback. The existing hook is the sole notification method.
4. Provide `MS_CLIENT_ID`, `MS_TENANT_ID`, `MS_CLIENT_SECRET`, `ARTICLE_WATCHER_STAGING_WP_AUTH` and `TEAMS_WEBHOOK_URL` through the existing secret mechanism. The WordPress value is the complete Authorization header. Keep secrets out of the target file.

Use this local JSON structure. Fill in the registered Entra IDs, verified category and webhook digest. Choose a fresh `e2e-` job ID followed by 32 lowercase hex digits before requesting approval.

```json
{
  "jobId": "e2e-b3660c8db12c4aa9a4afa60d64fb00b8",
  "site": "carpediemmedia96.sharepoint.com,5c8793d3-d568-422d-84f4-9e7c0704cb50,8361b3fa-81f5-4f7b-a08d-0d0a8c122886",
  "drive": "b!05OHXGjVLUKE9J58BwTLUPqzYYP1gXtPoI0NCowSKIbKPBlPDqqGRZ4JUvTckPVx",
  "root": "01LCOY4GQIU4P5TVWLJBHZHEWSXGF6MAVP",
  "lanes": {
    "00-raw-unedited": "01LCOY4GTO33QYZ7DAHNEICRY6Z6MS5IP5",
    "01-ready-for-wp": "01LCOY4GU7HSALSLDVXBGIRSV6Y4OTUUAL",
    "02-drafts-created": "01LCOY4GXV7MUVIT7RZ5AJ3OAPW6H2ZJ66"
  },
  "entra": { "clientId": "", "tenantId": "" },
  "staging": {
    "origin": "http://localhost:10059",
    "endpoint": "http://localhost:10059/wp-json/mcp/novamira",
    "category": null
  },
  "teams": {
    "teamId": "f4ec4b7b-36b3-45b7-9551-52e438941c44",
    "channelId": "19:52ec819092d0485f88c5036d3f81dd41@thread.tacv2",
    "webhookSha256": ""
  }
}
```

```sh
npm run e2e:external -- --preflight /absolute/path/targets.json
```

Add a `verification` object. Set `database` and `uploads` to the fingerprints confirmed for staging, and `scannerExclusion`, `stagingIsolation`, `teamsBinding`, `sharePointGrant` and `authorization` to the corresponding operator evidence references. The runner compares fingerprints and checks that references are present. The supervised operator validates the evidence and starts the run only after the scoped owner approval.

## Run and recover

Use Node 24 and a terminal. Save the final JSON evidence outside the working tree. The first command deliberately interrupts the local checkpoint after confirming the archive move.

```sh
npm run e2e:external -- --execute /absolute/path/targets.json /absolute/private/state --interrupt-after-move
npm run e2e:external -- --execute /absolute/path/targets.json /absolute/private/state
```

At the prompts, confirm the exact approved job and review the candidate bytes shown on screen. After the draft read-back succeeds, inspect ADVERTENSIES / automated-workflow. Paste the message link only after confirming there is exactly one card for the synthetic job and the correct post ID. A missing or ambiguous message leaves the job in `notification_unknown`. Inspect the channel and preserve state. The runner will not resend or move the folder from that state.

After the deliberate move interruption, wait for the existing five-minute retry checkpoint before the second command. Use the same target file and D1 directory. Remove a stale `runner.lock` only after confirming the recorded process is gone. The resumed run verifies that the archive folder has the original prepared folder ID, rechecks raw file IDs, eTags and hashes, replays ingestion and verifies the same draft and attachment. Confirm the Teams channel still contains one matching message.

## Evidence and cleanup

Preserve the final JSON and the local D1 evidence. Verify exactly one archived package, one draft, one attachment, and one Teams message. After evidence capture and with the scoped approval, remove only the recorded raw and archived test folder IDs, staging draft and attachment IDs and test message ID. Check the job identity and current parent on each artifact before cleanup. A recorded synthetic company folder can be removed only if this run created it and it is empty. Leave every existing lane, shared folder and historic submission in place. If any cleanup cannot be verified, record that ID and stop.

## One-job content-equivalence exception

The `--reconcile-existing` entry point applies only to job
`e2e-b3660c8db12c4aa9a4afa60d64fb00b8` and the approved PNG eTag transition
from `"{F48CD525-BDFC-4B9F-9490-683C1DAD8038},2"` to
`"{F48CD525-BDFC-4B9F-9490-683C1DAD8038},3"`. The historical modification
provenance is unverified. Plane comment `b8e80114-5159-49b6-bdaf-83aaac8272b6`
authorizes source implementation only. Execution requires a separate owner
decision after independent review and source integration.

The supervised operator must verify that separate decision in Plane before
preparing the local receipt. The receipt and terminal confirmation are
human-governance controls. The runner checks their binding locally and does not
independently authenticate Plane approval or check revocation. Keep the receipt
outside the working tree with the run evidence. It must contain:

- `ownerDecision` and `designReview` with the exact Plane comment IDs
  `b8e80114-5159-49b6-bdaf-83aaac8272b6` and `881e2041-d408-40f7-8415-4201ed192dde`.
- `executionDecision` with the separate Plane decision UUID and `reviewer` with the reviewer identity.
- `jobId`, `drive`, `rawFolder`, and `manifestDigest` from the approved checkpoint.
- `original` with the approved PNG fields `id`, `name`, `sha256`, and `etag`.
- `observedTag` with the exact accepted PNG eTag.

Use the existing target file and the same private D1 persistence directory
passed to the original `--execute` command. Inject the existing staging
and Entra credentials. Inject `ARTICLE_WATCHER_TEAMS_READ_TOKEN` with existing
delegated Graph access to read the approved channel. The webhook is unused.

```sh
npm run e2e:external -- --reconcile-existing /absolute/path/targets.json /absolute/private/d1 /absolute/path/approved-receipt.json
```

Run the command with both stdin and stdout attached to an interactive
terminal. When prompted, type the displayed line exactly, including the quoted
eTags and the separately verified Plane comment UUID:

```text
CONFIRM e2e-b3660c8db12c4aa9a4afa60d64fb00b8 "{F48CD525-BDFC-4B9F-9490-683C1DAD8038},2" -> "{F48CD525-BDFC-4B9F-9490-683C1DAD8038},3" <executionDecision>
```

Replace `<executionDecision>` with the UUID read back in Plane. Press Enter
to confirm. Ctrl-C, end of input, a blank line or any mismatch aborts before
the recovery database opens. Repeat the same supervision steps on replay.

The command verifies the originals, archive, existing staging draft and media,
ACF content, and Teams channel before advancing the local checkpoints. D1
appends one immutable event and advances both states in a single batch. The
SharePoint and staging checks cannot participate in the D1 transaction. A
failed post-commit read-back leaves the committed evidence in place and blocks
certification. Repeat with the same receipt only after resolving the read-back
failure. Each replay revalidates the external evidence and confirms the existing
event. This command has no cleanup mode.

## Slice 1 — independent operator-supplied staging input (source-only)

This supervised option accepts **one independently supplied DOCX** and **one explicitly selected PNG,
JPEG or WebP image**, instead of the bundled synthetic example. It is still restricted to
`synthetic/<jobId>` and the exact existing SharePoint, staging WordPress and Teams destinations.
It does not add a production Worker intake endpoint, a live AI provider, or editorial scheduling.

Create a private JSON input manifest (use absolute paths to **existing** local files, with
the exact original filenames; do not put client secrets in JSON):

```json
{
  "version": 1,
  "jobId": "e2e-00000000000000000000000000000001",
  "article": {
    "path": "/absolute/private/Client supplied article.docx",
    "sha256": "<64 lowercase hex characters: actual DOCX SHA-256>"
  },
  "featured": {
    "path": "/absolute/private/Cover photo.png",
    "sha256": "<64 lowercase hex characters: actual image SHA-256>"
  },
  "cta": {
    "authority": "approved-client-cta-reference",
    "lines": [
      "CTA opskrif: ...",
      "CTA teks: ...",
      "CTA bestemming: https://example.com/approved",
      "CTA knoppie: ...",
      "CTA slot: ...",
      "CTA beeld: featured"
    ]
  },
  "editorial": {
    "language": "af",
    "sourceSha256": "<same actual DOCX SHA-256>",
    "proposal": {
      "version": 1,
      "kind": "proposal",
      "diagnostics": [],
      "blocks": [
        {
          "role": "headline",
          "text": "Exact source-backed headline",
          "refs": [{ "paragraph": 0, "run": 0, "start": 0, "end": 27 }]
        }
      ]
    }
  }
}
```

The `proposal.blocks` example is **illustrative, not a valid complete proposal**. The
actual operator proposal must cover *every* source paragraph and run in original order,
with exact UTF-16 offsets and supported roles (`headline`, `summary`, `heading`,
`body`). Produce and inspect the offsets from the offline DOCX extraction; never
guess them. The editorial validator rejects omissions, unsupported edits, fabricated
claims, changed protected wording, unsupported formatting and incorrect structure.
`sourceSha256` ties the proposal to the exact original document bytes; a separate
operator must verify that the CTA authority really comes from the client.

After obtaining explicit **separate owner execution authorization for this exact fresh
job and input**, and completing the unchanged read-only isolation/credential preflight,
use a real TTY with Node 24:

```sh
npm run e2e:external -- --execute /absolute/approved/targets.json \
  /absolute/new/private/state --input /absolute/private/input-manifest.json
```

The CLI checks source SHA-256, image signature, strict editorial spans, CTA and canonical
candidate entirely locally before contacting Graph/WordPress/Teams. The terminal then
requires `EXECUTE <jobId>` and `APPROVE <candidateHash>`. Original filenames, bytes,
proposal, CTA and language are bound to the private D1 run; changing any on replay fails
closed. Existing `--execute` without `--input` retains the original synthetic
fixture behavior, including the separate `--interrupt-after-move` test mode.

The supervised operator must verify one WordPress **draft**, attachment and ACF CTA,
one Teams card, archive folder/manifest/hash/READY evidence, and the same IDs on replay.
The order remains **draft/media/ACF → Teams → archive**. No publication or scheduling
is performed. Do not reuse the preserved historic recovery D1 directory. Gate B stays CLOSED.
