# Offline editorial preparation

VAW-28A provides a local library for testing Pipeline A from an original
submission to an Article Watcher v0.4.0 candidate.

Create an EditorialPreparation instance with the known company IDs. Call
receive with a stable job ID, assigned company ID, original article filename
and bytes, and the job's media files. Supply each file's source ID and select
the featured image by that ID or record an explicit waiver. Call prepare with
the job ID and evaluation time in epoch milliseconds. See the offline spec
for example submissions, including Afrikaans and English prose under the
same v0.4.0 template headings.

The library accepts UTF-8 TXT, Markdown and a strict RTF subset with explicit numbered template
headings and structured CTA fields. It normalizes heading wrappers, surrounding
whitespace, line endings and the UTF-8 BOM. If the existing parser would omit
or reinterpret article or CTA copy, the job needs attention. Free-form rewrites and substantive copyediting belong to a later slice.
Use the DOCX entry point below for Word submissions. The media check uses the existing extension, size and signature
validation. Full image decoding is outside this slice.

After the CTA, a Google sleutelwoorde section can carry one keyword or
phrase per line with a single adjacent hash, such as #Fiets Herstel. The
library verifies that the production parser returns every keyword in order.
A spaced hash can be read as a Markdown heading and requires clarification.
The parser has no output fields for Hashtags or Teikenmark content. Empty
placeholders are accepted. Populated sections, duplicate sections and
trailing headings with extra text require editorial attention. The source
snapshot retains the original metadata for correction.

The returned candidate has its own job-based filename. Its change report
lists the original and output names, formatting edits and featured image
selection or waiver. The article report records three SHA-256 digests.

- `sourceSha256` hashes the original file bytes, including RTF markup when present.
- `extractedSha256` hashes the UTF-8 encoding of the extracted text before normalization.
- `outputSha256` hashes the UTF-8 encoding of the final normalized canonical text.

`lineChanges` records line edits during post-extraction normalization. A visual
comparison with the original RTF would require rendering the source document.

The job's source snapshot retains the original bytes and filenames.
Re-receiving identical input returns the existing job. A competing revision
or company returns a conflict and leaves the stored job alone.

A new job advances through raw_received, raw_validating, extracting, editing,
canonical_validating and ready. Input problems stop at needs_attention with
a reason. Correct that state with a new same-company revision, the expected
current revision and a reason. An unexpected local error stops at failed and
requires an explicit retry of the same revision. Cancel accepts a reason and
the current revision before ready. Ready and cancelled are terminal for
preparation. The process keeps previous corrected revisions in memory.
Persistence and cross-process deduplication belong to the integration work.

Ready means that the candidate passed preparation. Draft ingestion stays
not_started and publication stays awaiting_editorial_authorization. Missing,
invalid and past or due-now timestamps are publication exceptions. They leave
a safe candidate ready for draft ingestion. Scheduling and publication require
separate editorial authorization. The offline library contains no integration
with the Worker, WordPress, SharePoint, Teams or D1.

## Strict offline RTF

Supply a single ASCII-encoded RTF 1 document beginning with
`{\rtf1\ansi`. The header may declare Windows-1252 and one Unicode fallback
character, in that order. Represent non-ASCII text with printable
Windows-1252 hex escapes or signed BMP Unicode escapes followed by a
literal question mark fallback. Use `\par` and `\line` for text boundaries.
Physical CR and LF in the RTF source are formatting whitespace. Balanced
nested groups and bold, italic, underline and paragraph resets are supported.
Escaped braces, backslashes and the supported quote and dash controls retain
their text values.

The adapter rejects raw non-ASCII bytes, unknown control words, alternate
encodings, surrogate code units, malformed groups and every destination
group, including font tables, fields, headers, tracked changes and objects.
It rejects text that the existing extractor would change, apart from outer
whitespace. This deliberately excludes many ordinary Word exports. For
an unsupported file, supply the explicitly templated copy as UTF-8 TXT
or Markdown and retain the RTF as the original submission revision.

## Offline DOCX

On Node 24, call `receive` as for other source formats and then await
`prepareDocx(jobId, now)`. Continue calling synchronous `prepare` for TXT,
Markdown and supported RTF. DOCX preparation allows one in-flight attempt
per job. The job can be corrected, retried or cancelled after the attempt
ends under the existing revision guards. Both `get` and idempotent
`receive` report `extracting` during this attempt.

The DOCX result records extractor `offline-docx@1`, original source ID,
name and SHA-256, and an explicit extraction outcome. The result's source
snapshot and revision identify the original file, company and job. The
extract contains ordered paragraph blocks, declared style IDs, recognizable
heading or quotation roles, and ordered runs with their declared character styles, resolvable roles and text, tab and break tokens. Exact extracted
text and its separate SHA-256 are available for a complete or usable partial
extract. A failed package carries diagnostics. Unsupported material such as
tables, links, numbering, tracked revisions and embedded content produces an
incomplete outcome and requires editorial review.

An unstructured complete extract stays in `needs_attention` with its source
and extraction artifact. A guarded correction preserves that revision for
inspection. Canonical preparation also stops for non-template styled headings, styled quotations and
inline breaks because the canonical parser has no corresponding structure.
Only complete extracts that pass the canonical, CTA and media checks can
reach `ready`. Draft ingestion and publication still require their own
workflow.

The v1 caps are 4 MiB per ZIP archive, 128 entries, 8 MiB expanded per entry
and 32 MiB expanded overall. XML caps are 2 MiB per parsed part, 8 MiB total,
64 levels, 150,000 elements and 64 attributes per element. Extracted text is
limited to 400,000 UTF-8 bytes. The ZIP reader checks local and central
records, covered byte ranges, CRC32 and actual sizes. Node inflation stops
at the entry or remaining archive budget and verifies input consumption.
XML with DTDs or custom entities is rejected. External content is never
fetched. ZIP64, encrypted files, unsupported methods and malformed packages
require a fresh export.

Run `npm run test:offline -- --run` on Node 24 for the editorial preparation
and DOCX acceptance tests. The DOCX fixtures are synthetic. These limits
describe the offline contract. Intake coverage and operational compatibility
belong to the separate rollout gate.
