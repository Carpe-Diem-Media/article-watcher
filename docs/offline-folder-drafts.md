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

## One new sponsored TEST folder

The separate `standing-machine-arrival-test-v1` mode is for a supervised test of a folder that does not exist when the operator starts the session. It uses the same `machineDraftTest` authority, staging fingerprints, machine principal, one registered company, approved policy, budget, clock, STOP, handoff and invocation lock. The existing exact-job mode still requires its job and source digest.

In arrival mode omit `job` and `sourceDigest`. Set the bounded `watch` above with exactly two filenames and provide `originalHashes`, an object mapping each exact filename to its approved lowercase SHA-256. Use one synthetic article and one featured image. The existing private binding must be able to resolve the newly discovered job and its matching authorized READY destination. This mode grants no folder creation or provisioning rights.

1. Start the protected session before uploading. Wait for its private `<approval digest>.arrivalBaseline.json` listing in the pass directory. All existing RAW folder IDs and names are excluded.
2. Add exactly one new `vaw-58-test-` job folder in the approved RAW lane. Files may arrive separately. Two stable, complete metadata observations are required. Competing eligible arrivals, replacement or withdrawal stop the watch.
3. The launcher records the selected job, folder ID, inventory revision and expected source digest in `<approval digest>.arrivalSelection.json`. The selection reserves this job only. The scoped reader must verify the actual bytes against the approved hashes before preparation. The existing editorial snapshot independently verifies the digest before inference.
4. Admission and restart both compare the RAW listing with the original baseline. After reading the selected inventory, discovery lists RAW again before admitting the folder for content access. The same folder must still be the only eligible arrival and its revision must match. This last listing defines the admission snapshot. It cannot lock SharePoint against later uploads. Finish replay before adding another TEST folder. A baseline without a complete selection holds for operator disposition. Preserve both records. Never delete a claim, retry uncertain effects or widen the watch to another folder.

This mode has offline fixture coverage only. Real use requires a reviewed binding and a separate staged release for the exact test. It does not start the legacy scanner, authorize production access or enable ordinary editorial dispatch.
