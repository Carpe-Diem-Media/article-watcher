# Supervised external article test

This runner imports one article as a staging draft. It accepts a separately approved staging submission or uses the built-in synthetic fixture. It uses the existing ADVERTENSIES SharePoint workflow, the existing Teams Workflows webhook and one private local D1 database. The legacy scanner and production client configuration are outside the runner.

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

## Run one supplied staging submission

Get a separate owner execution decision in VAW-28 for a fresh job ID, the exact input manifest digest, and the SharePoint, WordPress and Teams destinations. Use a new private state directory. Have the named editor operate the supervised terminal. The runner checks the configured digest and authority fields. The operator verifies the actual Plane decision and the editor's authority before execution. Gate B remains closed.

In an owner-only directory outside the repository, place the DOCX and explicitly selected JPEG, PNG or WebP next to `input.json`. Each original must be a regular file of at most 3 MiB. Use its original basename and the lowercase SHA-256 of its exact bytes. Use a supported DOCX that needs an editorial proposal and supply the existing version 1 proposal object inline. The approved manifest ties that proposal to the original bytes. The validator checks each span against the extracted DOCX and rejects a document that does not produce a reviewable proposal. See the [editorial proposal contract](offline-editorial-preparation.md#opt-in-editorial-transformation).

The manifest has these fields:

- `version` is `1`. `jobId` matches the fresh job in the target file.
- `article` and `image` each have `name` and `sha256` fields.
- `language` is `af` or `en`. `editor` is the approved editor's identity for the audit record.
- `cta` contains `authority`, the approved CTA reference, and `lines`, the exact structured CTA lines.
- `proposal` is the version 1 object with `kind: "proposal"`, `blocks` and `diagnostics`. Use the exact run offsets of the approved original.

Run `sha256sum /absolute/private/input.json` on the final manifest and compare it to the digest in the execution decision. Set `verification.inputSha256` in the target file to that digest and `verification.authorization` to the execution decision reference. Use the preflight above and verify all five evidence references. Keep the manifest, originals and terminal output private.

```sh
node --env-file="$HOME/.config/article-watcher/staging.env" scripts/external-e2e.mjs \
  --execute /absolute/private/targets.json /absolute/private/new-state \
  --input /absolute/private/input.json
```

Check the printed `inputSha256` before typing `EXECUTE <jobId>`. After both RAW uploads, the runner reads each original by its exact path and item ID. Each observation checks the upload identity, parent, filename, size and approved SHA-256. It samples at least one second apart and requires both eTags to agree across reads for at least five seconds within a 20-second deadline. A provisional eTag change resets the quiet period. A changed identity, size or hash stops the run immediately.

The private `original-stabilization.jsonl` records the upload identities, observations and outcome. If stabilization fails, preserve that file, the new RAW package and D1. The runner has saved no original identity checkpoint and will not adopt those files on replay. After the checkpoint is saved, the runner still stops on any original identity, eTag or hash mismatch.

Review the exact candidate against the approved original, CTA and proposal, then type `APPROVE <candidateHash>` only to approve those bytes. Any other response rejects the candidate and releases no READY package. A new attempt after rejection requires a fresh approved job. The runner verifies the draft, featured media and ACF before posting the Teams card. Confirm exactly one card for this job and draft, then paste the link copied from Teams. The runner accepts HTTPS links from `teams.microsoft.com` and `teams.cloud.microsoft` with either a raw or percent-encoded channel ID. The link must match the approved team and channel, and its tenant must match the approved Entra tenant if present. If link validation fails, preserve the checkpoint and hold the run. Archiving requires a verified link.

A successful command exits 0 and emits a final JSON record with `status: "archived"`, the input and prepared manifest digests, raw and archive folder IDs, original item IDs, eTags and hashes, the WordPress post and attachment IDs, and the Teams message link. Verify those values and confirm the job is absent from READY. An identical replay with the same manifest, decision and state directory returns the same IDs without another draft, attachment, card or move. If the manifest, authority or originals change, stop and preserve the existing state. Use the cleanup procedure below only with scoped approval.

## Run the built-in fixture with a deliberate interruption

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

## VAW-28 existing Teams notification recovery

This procedure is restricted to job `e2e-96e750ddb5834ae2b0cc05d2ff13da51`. The first staging run left the importer in `notification_unknown` and the editorial journey in `ready`. The new recovery verifies the already delivered Teams card and the existing unpublished WordPress draft, then moves the same READY folder to the archive. Use the original job targets, original approved input manifest and source files, and the existing D1 directory. Preserve the previous failed job and use the historical reconciliation command only for its own separately approved incident.

1. Fetch and fast-forward local `main`. Independently verify the merged SHA and successful post-merge GitHub CI. Confirm the previous runner is stopped. Keep the job directory and its `d1` directory owner-only (`0700`), and private JSON files at `0600`. Leave the original `targets.json` and its consumed execution authorization intact.
2. Under the job directory, prepare `notification-safeguards.json` with exactly `jobId`, `operator` (`JC Schoeman`), `checkedAt` (ISO UTC timestamp of a check within 30 minutes), and evidence references `scannerDisabled`, `scannerExclusion`, `stagingIsolation`, `sharePointGrant`, and `teamsBinding`. Use private evidence IDs consisting of letters, numbers, dots, underscores or hyphens. Independently check that the scanner flag is off and excludes nested staging packages, the loopback staging instance is isolated and cron is disabled, Entra has the existing site-specific grant, and the Teams channel binding is current. The runner tests the available destinations and fingerprints directly. The supplied references document the manual checks, including the Entra grant scope and deployed scanner configuration.
3. Use Node 24 and the staging environment file. Inject a fresh delegated Teams Graph read token from the approved tenant into the process environment as described in AGENTS.md. Recovery uses no webhook. Keep all evidence and both commands' output private. Run the verifier first:

   ```sh
   umask 077
   aw_job="$HOME/.local/state/article-watcher/e2e-96e750ddb5834ae2b0cc05d2ff13da51"
   aw_input="$aw_job/candidate/input.json" # Set to the original approved input.json inside this job.
   node --env-file="$HOME/.config/article-watcher/staging.env" scripts/external-e2e.mjs \
     --verify-notification-recovery "$aw_input" "$aw_job/notification-safeguards.json" \
     > "$aw_job/notification-verification.json"
   ```

   Check for `read_only_verified`, phase `held`, and the exact job, message, merged commit, original input and RAW hashes, READY manifest, staging draft and attachment IDs, D1 checksum and full checkpoint. The verifier opens a disposable clone of the private database and WAL. It requires the existing archive company folder, the preserved RAW and READY identities and exact locked eTags, the staged WordPress draft/media/CTA, and complete readback of the approved Teams channel. Preserve any failure evidence and stop on a discrepancy.

4. Obtain a **new** Plane owner decision binding the entire `verification` object and its `evidenceDigest`, including the allowed effects of the two D1 transactions and the same-folder READY move. Save `notification-approved-receipt.json` with `verification` copied unchanged from the verifier output, plus `approval` containing `decision` (the new Plane UUID) and `evidenceDigest` (the verifier's digest). Never put the new decision in `targets.json`. The operator must verify the Plane decision independently. The runner binds the supplied decision to the evidence and terminal confirmation.
5. Only with that approval, refresh the safeguard checks and token. In JC Schoeman's interactive terminal, record the session to a new owner-only file, and run:

   ```sh
   node --env-file="$HOME/.config/article-watcher/staging.env" scripts/external-e2e.mjs \
     --recover-verified-notification "$aw_input" "$aw_job/notification-safeguards.json" \
     "$aw_job/notification-approved-receipt.json"
   ```

   Review the displayed IDs and hashes, then enter the exact `RECOVER` line shown by the runner. It checks source and safeguards again, obtains the existing runner lock, and safeguards a checksum-verified copy in `notification-recovery-backup` before opening the existing D1 database for writes. Keep that backup untouched. The first batch records the notification and decision, inserts the existing draft's processed record, and enters `archive_pending`. It then verifies and moves the existing READY folder. An archive readback with identical ID, manifest, marker and originals gates a second batch to `archived/moved` and `awaiting_editor`. Save the final JSON including pre/backup/post checksums and final rows and event history. The draft remains unpublished.
6. On an uncertain PATCH result the runner reads back the location before proceeding. If the evidence remains inconclusive it stops. For a confirmed interruption before movement or after movement before the final batch, reverify first. A separately supervised replay under the **same** receipt may finish from the committed `pending` or `complete` phase. Revalidate the same evidence references before refreshing `checkedAt`. The same receipt and exact committed evidence are required on replay. Check that READY is absent, archive has the same folder ID, the exact Teams card and WP IDs remain, no second move or audit event occurred, and final D1 is `archived` / `awaiting_editor`. If a lock remains after interruption, confirm its recorded process is gone before removing it. Preserve the receipt, backup and journal and stop if any authority, identity, checksum or external evidence diverges.
