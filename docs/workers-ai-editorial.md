# Workers AI editorial preparation

The supervised Node process can use `createWorkersAiEditorial` with
`createFolderEditorialPreparation`. The model receives no tools. Source text
and client instructions go in the data message. The trusted preparation caller
resolves the language, editorial profile, advertiser facts and destination.
This adapter uses the existing v2 validation and review requirements.

Use the approved account ID, an account-scoped Workers AI inference token
from the supervisor's private runtime environment, and a single persistent
mode-0700 evidence directory shared by every process that reserves budget for
that account. Bind `createWorkersAiBudget` as the adapter's `reserve`
function. Supply a trusted, current account-wide usage reader. The reader must
verify the Workers plan and supply the total Neurons used in the current UTC
day. Authentication to the model catalogue alone does not establish either
fact. Keep the token out of evidence and logs.

The guard defers work if metering is unavailable, stale or for a different
account. This implementation admits only Workers Free because a Paid account
with concurrent consumers can cross the free threshold after a usage read.
Cloudflare enforces the Free account limit. The local ledger is not an
account-wide spending cap. It counts reservations for failed or interrupted
requests and records reported usage separately without crediting it back
against the day's conservative reservations. A crashed reservation lock
defers work for that account and UTC day. Preserve its evidence.

The folder preparation path recognizes pre-inference budget deferral before
allocating an inference attempt. A confirmed provider quota refusal is
durable and defers that attempt until the next UTC day. Reconsider deferred
jobs at their next eligible scan after the allowance renews. The inherited Worker cron and its historical v1 AI path use
their existing behavior. The supervised path is not installed on cron.

For reviewed releases, pass the same folder preparation instance into the
signed routed preparation stage as `folderEditorial`. The stage checks the
current admission, finds the exact RAW job and resolves the article by
identity. The durable loader revalidates the approved proposal and source
evidence. The existing release path verifies the mapping and signs the
release decision. Neither loading nor releasing a reviewed proposal invokes
the model.

## Model evaluation

Run the six synthetic source fixtures offline with this command.

```sh
npm run test:offline -- --run test/folder-editorial.node.spec.ts -t 'six synthetic'
```

Start a live compatibility run only after the plan, model rights and fresh
account-wide metering are verified. Reuse the same durable proposal directory
and synthetic fixture inputs. For one authorized live compatibility check, set
`VAW28_SYNTHETIC_EVALUATION_BINDING` to an absolute, canonical path to an
operator-owned mode-0600 .mjs file. The module exports a default object with
`account`, `token`, `model` and `budget`. The budget object supplies
`directory`, `dailyNeurons`, `reserveForOtherUsage` and the verified
`readAccountUsage` callback. The harness refuses this binding in CI. Set
`VAW28_SYNTHETIC_CASE` to one fixture ID. The default is `en-quote`.
Run the same command above. The harness admits only the selected synthetic
article, reports its binding and stores the proposal and metering evidence
in the private directory. A repeat with unchanged inputs reuses the proposal.

Record the exact model, proposal binding,
elapsed time, reported tokens and Neuron estimate. The two authoritative
conflicts should hold without inference. Blind the four remaining outputs for
editorial review. Reject changed facts or protected quotes, invalid schemas,
changed destinations and unresolved material uncertainty. Score natural
language (30%), restructuring (25%), Voelgoed tone and readability (20%),
CTA (15%) and SEO (10%). Record manual correction effort separately.

Cloudflare's listed Neuron rates imply approximately 232 Neurons for GPT-OSS
120B, 82 for Gemma 4 26B and 110 for GPT-OSS 20B at 3,000 input and 2,000
output tokens. With the entire daily allowance free and no retries, those
rates imply roughly 43, 122 and 91 articles per day respectively. The local
reserve uses the configured completion ceiling and a conservative input
bound, so actual admission capacity is lower. Other account traffic, failed
requests and reasoning work can reduce it further. No model quality, latency
or production capacity measurements have been collected.

See the [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/),
[REST API](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)
and [OpenAI-compatible endpoints](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/).

## Voelgoed editorial knowledge

The runtime loads the model-independent `guidance.json` and
`examples.json` files in `src/voelgoed-editorial`. The assembler puts the
rules and one applicable teaching example in the system message. It sends
the trusted house style and ordered current sources separately. Source
references only address the current evidence. The proposal identity pins
the editorial revisions and a digest of the complete corpus. Changing them
does not alter stored approval evidence.

The checked-in records are provisional synthetic examples. Use the same
record format for a future private corpus. Capture the submission,
unacceptable output, editor-approved article with CTA and SEO, corrections
and the reason for each correction. Record language, content type, tags,
protected facts, permitted edits, version and approval status. Keep
confidential submissions and examples in Voelgoed's private editorial
storage. An editor must approve changes before any private records enter
runtime configuration. This implementation loads only the checked-in
synthetic corpus.

### Research package v0.1.0

The local synthetic evaluator opts into the supplied provisional package.
The normal adapter retains its existing corpus. The research loader verifies
the manifest hashes of the factual rules, voice guide, language profiles,
promotional template and teaching records before use. It adds at most one
relevant fictional teaching example. The request can omit that example if
the full request would otherwise exceed its byte limit. The source and
required instructions remain intact.

The proposal identity records the research version, provisional status and
component digests. The ZIP also contains research notes, the agent workflow,
the evaluation rubric and independent holdouts. Those files are reference
material outside the runtime prompt. English is a provisional adaptation
of the observed Afrikaans voice. The package needs editorial sign-off
before production use.

The local synthetic evaluator accepts the package holdout IDs `H-AF-01`
through `H-AF-03` and `H-EN-01` through `H-EN-03`. These fixtures live
under `test/` and are never loaded into teaching context. After admission
and execution, look for `evaluation-<case>-<timestamp>.md` and the matching
JSON in the private evidence directory. They record the request hash,
selected teaching example, inference usage when reported, validation
outcome and bounded sanitized model content. Field diagnostics are advisory.
The preparation validator makes the acceptance decision. An editor records
required corrections and quality scores separately. Ordinary article
processing does not use this capture path.
