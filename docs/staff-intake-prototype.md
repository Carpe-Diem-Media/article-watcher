# Staff intake prototype

Use this worksheet to propose metadata for an article. Keep it outside the
RAW folder. Upload the original article and one supported image to the assigned
job folder. Use the filenames shown in the verified file list. Use the same
company and job reference when correcting a proposal.

- **Maatskappy** (`company`). Choose the registered company assigned to this job.
- **Werkverwysing** (`job`). Use the reference supplied for this article.
- **Artikel** (`article`). Choose the original article filename.
- **Hooffoto** (`featuredImage`). Choose the featured image filename.
- **Oproep tot aksie** (`cta`). Enter one line per field.
  - Opskrif (`heading`)
  - Teks (`body`)
  - Bestemming (`url`). Use a public HTTPS link.
  - Knoppie (`buttonLabel`)
  - Slot (`closingText`)
  - Beeld (`image`). Choose `featured` to reuse the featured image in the CTA or
    `none` for a CTA without an image. Both choices still require a featured image
    for the current routed package.
- **Verlangde publikasiedatum en -tyd** (`requestedLocal`). Use South African local
  time, for example `2026-12-05T09:30`. A blank, invalid or overdue date raises
  a publication exception. This prototype does not schedule publication.
- **Taal** (`language`). Optional. Use the company's configured `af` or `en`.

For example, job `workshop-01` selects `submission 9.txt` and `Bicycle.png`.
Its CTA heading is “Bicycle repair workshop”, body “Read what you need to
bring.”, destination `https://example.org/bicycles?lang=en`, button “Read more”,
closing text “See you at the workshop.” and image choice `featured`.

## Local fixture

On Node 24, run `npm run test:offline -- --run test/staff-intake.node.spec.ts`.
The fixture maps this proposal into deterministic editorial preparation and
checks exact copy and CTA. It also demonstrates correction and revalidation.

## Integration contract

Pass a plain worksheet object to `validateStaffIntake`. The input adapter
must reject duplicate field names before constructing that object. Arrays or
extra fields in the worksheet are invalid. No spreadsheet or JSON ingestion
is provided here.

The trusted caller supplies the current verified inventory, registered profile,
assigned company and job, authoritative CTA reference, evaluation time and the
expected inventory digest from the earlier trusted selection snapshot. Do not
derive the expected digest from the current readback. Pass a trusted
`reviewedProposalDigest` when checking an already reviewed proposal against a
new readback. A changed CTA invalidates that digest even when the editorial
source revision stays the same.

Use the returned submission, language, source revision and transform inputs
with the existing setup and approval checks. Retain the existing exact review
binding and bind the CTA inputs in the setup. The proposal digest is a freshness
check for a trusted caller. It carries no approval or execution authority.
Invalid requested dates remain publication exceptions through preparation.
A correction requires fresh validation and any applicable guarded review.

The prototype runs offline. Wiring it into native SharePoint Article Jobs
metadata and evaluating staff-approved client samples remain separate work.
