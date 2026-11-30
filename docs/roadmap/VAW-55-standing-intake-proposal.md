# Proposed standing company intake amendment

VAW-55 proposes extending the reviewed company namespace configuration with an enabled flag and a pinned standing grant. Each grant records its issuer and reference, company, exact SharePoint namespace, revision and digest, validity window, stages and scoped destinations. Offline fixtures use a synthetic issuer. Live company grants and live execution require a separate owner decision. VAW-28 v0.2.0 remains proposed and Gate B remains closed.

A grant permits intake only while the configuration enables the company, the grant is in its validity window, and its pin and scope match. Withdrawal or expiry denies further authorized effects and preserves historical evidence. Admission must bind the verified original bytes and identities, media decision, editorial revision, campaign evidence and active routing policy to the composite job key. Existing durable holds and checkpoints govern qualification and replay. A changed inventory requires new admission.

The fixture grant may permit selection of the single eligible image or record a no-image waiver. Multiple images require explicit selection, and a featured CTA requires selected media. Existing routing policy resolves categories and campaigns. The existing handoff grant separately authorizes draft, Teams and archive effects.

Run the isolated fixture with Node 24 and `npm run test:offline -- run test/standing-operator.node.spec.ts`. It supplies synthetic company configuration and separate fixture handoff grants to the shared operator. It uses local D1 and fixture transports for SharePoint, WordPress and Teams.

Missing current authority before admission or handoff leaves the job pending. A changed binding after initial qualification records a durable discovery hold and preserves the original qualification. Restoring the original inventory does not clear that hold. If authority changes inside handoff, existing ownership and reconciliation rules still apply.
