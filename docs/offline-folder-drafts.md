# Offline folder drafts

These cases use synthetic material, a local database, and simulated providers. No category is inferred from article text. The legacy scanner and production launcher have no new entry point.

## Ordinary editorial articles

1. A trusted reader binds the site, drive, parent, approved category folder ID, job and source revision. Return null on withdrawal or expiry. Resolve the observed folder through `resolveEditorialFolder` and verify the assigned child and parent against a fresh, authorized taxonomy observation.
2. Pass the returned route to `LocalArticleJourney` with empty promotional inputs. Use `prepareEditorialDrop` with one article and one JPEG, PNG or WebP image in the selected folder. Both files need an identity and revision. The ordinary `prepare` method cannot select this route.
3. The package keeps the originals and the extracted text. Each nonempty line becomes one escaped paragraph. The first two nonempty lines supply a provisional title and excerpt. If there is one line, it supplies both. An editor checks these before publication. A structured promotional CTA, unsupported content, missing image or mismatched revision stops preparation.
4. The machine releases only the exact offline draft package. The importer creates an unpublished draft, attaches the featured image and skips promotional ACF entirely. It verifies the draft before notification and on recovery. An ambiguous notification must be reconciled. The same prepared folder is archived, then the job reaches `awaiting_editor`. No model call, scheduling or publication is part of this route.

The identifier of an approved folder selects its category. A display name alone grants no authority. Live category bindings and standing editorial intake remain separate decisions.

## Sponsored drafts

The fixed sponsor policy still requires a structured CTA. The single private pilot alias `offline-sponsor-01` may select category 673 in an isolated test on a .test host. The category must have slug `promosies`, parent ID zero and hierarchy eligibility. The decision keeps the assigned category in the existing `child` field and explicitly records `parent: null`. No fake parent is created. Other sponsors and live environments retain the existing child-category rule. The provider contract remains a standard WordPress post.

## Waiting for a protected TEST package

An owner-pinned `machineDraftTest` can optionally include a bounded metadata watch. An example follows.

```json
{ "watch": { "intervalMs": 2000, "maxWaitMs": 30000, "filenames": ["Article.txt", "Featured.jpg"] } }
```

The interval is 1–30 seconds. The wait must exceed the interval and cannot exceed five minutes. Include the exact client instructions filename if the approved package uses it. Only approved, partial arrivals can wait. Two consecutive complete observations must match. The watch bounds Graph reads with its deadline, honors STOP and returns to the existing single-job admission path. Timeout or an invalid inventory never authorizes inference.

The source digest still binds the expected folder and item identities and byte hashes. A newly uploaded package with unknown item IDs cannot use a guessed digest. This is a supervised TEST invocation for a preidentified package. It does not install a background scanner, admit new advertisers or retry uncertain effects.
