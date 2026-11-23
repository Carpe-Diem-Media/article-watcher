# VAW-34 loopback amendment v0.1.0

This amendment adds one exception to the WordPress transport admission in the [accepted two-company preflight contract](VAW-28-staging-preflight-v0.1.0.md). The prior contract records the original unconditional loopback block. This amendment applies to source-only, read-only preflight. Dispatch still requires HTTPS. Synthetic E2E, recovery and production scanner policy retain their existing guards.

## Approval and evidence

The exact permitted values are `http://localhost:10059` and `http://localhost:10059/wp-json/mcp/novamira`. The standard owner record still binds the exact two-entry target bytes by SHA-256 and authenticates the pair, operator/editor grants, scanner exclusion and pilot D1 isolation. For loopback, supply an additional authenticated `authority.loopback` with the two exact URLs, executing source SHA, approved isolation evidence digest, UTC millisecond validity window, and expected listener process ID, process start identity, owner and network namespace.

The optional `dependencies.loopback` must supply the independently established executing source SHA and an `authenticate` verifier for the complete authority and exact target bytes. `verifyIsolation` independently authenticates the approved evidence record and observes the current socket, localhost resolution, operator and listener namespace, listener ownership, exposure and staging backend. Its observation must fall within the approved window and remain unexpired throughout the read. A valid local observation binds the approved isolation record digest and exact endpoint. All observed listener and resolver addresses must be loopback, with a matching listener for each resolver address. The verifier must establish no external access path, including forwarding, proxying or tunnelling, and attest staging-only database and uploads fingerprints without using the WordPress credential. A computed digest or a caller-supplied flag alone establishes no authority.

The shared gate checks evidence against all loopback targets before any loopback credential request. The gate calls `loopback.client` only after admission and rejects a returned origin, endpoint or category outside the target. The fixed Novamira read-back disables redirects, checks staging configuration, category, ACF and permissions, and compares database/uploads fingerprints before the scoped draft lookup. A mismatch, missing verifier or expired observation blocks. HTTPS targets continue through the existing WordPress dependency.

## Review boundary

The local adapter is executable trusted code. It must authenticate authority and perform the independent observations described above. The source checks their bindings and timing. It provides no live verifier, no kernel isolation or proof that an unreviewed module follows the contract. Before VAW-33 invokes it, independently review the exact adapter, trusted evidence sources, credential acquisition and local listener/backend isolation. Keep private authority and provider evidence outside the repository.

The tests use fixture authority, isolated D1 and injected transports to exercise admission, rejection and redirect handling. This amendment grants no live invocation, dispatch, provider writes or publication authority. VAW-33 remains Blocked.
