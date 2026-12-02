# Promotional article template — v0.1.1

Experimental v0.1.1: Use descriptive headline, summary, CTA and SEO, including the focus keyword. Keep prices, discounts, free-admission and commercial eligibility claims in the body only. Retain their complete source clauses verbatim. For informational destinations invite readers to learn more; do not imply bookings, sales, walk-ins or registration.

Choose ONE primary editorial shape; do not force all shapes into every article.

| Shape | Flow |
|---|---|
| Reader-help | Recognisable question or concern → source-supported explanation/advice → relevant partner support → verified action |
| Product/service | Clear product/service proposition → specific supplied features or practical use → verified action |
| Offer/event | Exact offer or event → reader relevance → eligibility, inclusions, time and place → verified action/conditions |
| Human/faith/community | Verified person/story/reflection → meaning → practical support/action; preserve attribution and authentic viewpoint |

## Existing folderEditorialSchema v2 output

Return one JSON object only. Do not emit numbered Afrikaans canonical formatting yourself: Article Watcher builds it. All fields are required in the existing contract (including cta.closingText); use concise nonempty source-supported strings. The application, not the model, inserts verified CTA destination, image and routing. Do not output URLs. Do not create a second CTA in the article body; existing layout may show the same module in more than one position. Preserve exact terms/disclosures in appropriate body text; if impossible in the current format, flag uncertainty for review.

- `version`: 2.
- `headline`: reader-facing, specific, accurate, sentence case. No clickbait, unjustified superlative or altered commercial scope. Do not insert [Promosie] unless the approved editorial contract explicitly requires it; category is application-controlled.
- `summary`: concise standfirst, normally 1–2 sentences. Summarise the central point and actual value; not unsupported new claims.
- `sections`: 1–24 under existing schema; each `heading` nonempty, `paragraphs` nonempty array of plain-text strings, `refs` nonempty unique zero-based source indexes. One section is sufficient for short inputs; no mandatory three headings. Descriptive headings; keep paragraphs readable and avoid duplicate introduction. Include necessary source-supported facts, terms and quotes.
- `cta`: exact keys `heading`, `body`, `buttonLabel`, `closingText`. One useful invitation, one action. If only an information page is verified, use neutral information language. No invented transaction capability, promise or urgency; closingText must be nonempty under current v2.
- `seo`: exact keys `title`, `description`, `focusKeyword`. Faithful concise title and description and one primary search phrase. No claims different from body, no fictitious publisher/advertiser, no keyword list. Proposed targets 45–65 title characters and 120–160 description characters are flexible heuristics, not mandatory historical rules; shorter is fine for sparse sources. Follow actual application limits first.
- `refs`: nonempty unique current source indexes for headline, summary, CTA and SEO. Do not cite example-local indices or instruction-only evidence as support for facts.
- `uncertainties`: array of material issues, empty only when no unresolved issue is known. Do not invent a resolution to get an empty array.

Short input: preserve source scale. For a rich input, add logical structure and useful transitions; no unsupported explanatory additions. Preserve complete high-risk source clauses where necessary, and check for contradictions elsewhere. Never invent evidence, guarantees or author experiences.
