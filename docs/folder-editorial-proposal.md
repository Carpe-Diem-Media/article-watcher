# Folder editorial proposal

Place one article and one eligible image in the existing company/job RAW
folder. Add `Client instructions.txt` only when needed. The reserved name is
matched case-insensitively, and duplicate names hold the package. Original
names and bytes remain intact. This entry point opts into proposal-only
discovery. Existing standing READY discovery keeps its inventory rules.

`createFolderEditorialPreparation` accepts injected Graph and transfer
transports, a current company authority check and a trusted campaign
resolver. The resolver receives the verified original files. It can use
explicit client details only where the authenticated company policy permits
them. It reports missing or conflicting campaign facts rather than selecting
an unverified default. It supplies the exact approved URL, language, house
style, configuration revision, protected literals and any publication
instructions. The adapter does not infer authority from arbitrary client prose.

Use `discover()`, then `prepare(job, { now })` on a discovered candidate.
The model receives protocol v2, a JSON schema and indexed source strings.
The model proposes the headline, summary, ordered sections, CTA copy, SEO
and uncertainty. It cites indexed inputs for the sections and other copy.
The adapter keeps the destination, featured image, job identity and date
outside model output. Instructions are data and are never accepted as
authoritative claim evidence on their own.

The validator rejects wrong shapes, invalid references, invented protected
literals and omitted protected source content. It checks exact quotations
and common literals such as figures, prices, percentages and offer wording.
The existing canonical parser checks the assembled article and CTA, including
the exact trusted URL. A reference or literal match cannot establish the
meaning of a paraphrase. A human editor reviews the article, generated CTA,
SEO, source references and campaign context together.

Completed outcomes are stored in the existing private routed evidence
directory. An exclusive claim precedes each model call. The first transient
failure may be retried once with its exact `retryRevision`. Incomplete claims
require operator disposition because the earlier model call may have run.
Input changes create a new revision. A restart reuses a completed proposal
under the same pins.

Call `review(job, binding, actor, action)` with the exact candidate and report
binding. The caller supplies human review authorization. Stale inputs,
changed CTA or SEO, or unresolved uncertainty block approval. The recorded
decision covers the proposal only.

The fixture entry point performs no READY release or dispatch. A later
guarded release must carry the full original inventory, including
instructions, and bind the reviewed SEO alongside the article and CTA.
Novamira draft, media, ACF and SEO write/readback belong to that next slice.

## Guarded READY handoff

For a routed reviewed release, pin the human proposal binding, original
article ID and reviewed SEO in `ReadySetup.reviewedEditorial`. Use
`loadApproved(job, binding, actor)` as the producer's loader. It reads the
durable decision, rechecks the source and campaign revision and checks
current reviewer authorization without invoking the model or recording a
second editorial decision.

The versioned `reviewedEditorial` evidence in the release decision and
manifest retains the original human decision. The READY binding separately
hashes the approved article bytes and report bytes and carries the existing
route pin. The reader reconstructs the reviewed candidate from the exact
article bytes, SEO and original publication information and checks the
human's canonical-JSON hash. The checkpoint and manifest continue to bind
the full original inventory. The optional instructions file is verified as
an original and is excluded from featured-media selection.

Release evaluates the publication exception at the approved setup time
without changing the reviewed requested date. The existing guarded draft
operation writes the reviewed SEO values and checks them in its existing
readback and recovery path before Teams or archive. Historical packages
keep their existing SEO defaults and READY contracts.
