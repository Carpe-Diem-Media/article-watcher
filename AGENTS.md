# Cloudflare Workers

STOP. Your knowledge of Cloudflare Workers APIs and limits may be outdated. Always retrieve current documentation before any Workers, KV, R2, D1, Durable Objects, Queues, Vectorize, AI, or Agents SDK task.

## Docs

- https://developers.cloudflare.com/workers/
- MCP: `https://docs.mcp.cloudflare.com/mcp`

For all limits and quotas, retrieve from the product's `/platform/limits/` page. eg. `/workers/platform/limits`

## Commands

| Command | Purpose |
|---------|---------|
| `npx wrangler dev` | Local development |
| `npx wrangler deploy` | Deploy to Cloudflare |
| `npx wrangler types` | Generate TypeScript types |

Run `wrangler types` after changing bindings in wrangler.jsonc.

## Local Explorer (Debugging & Inspection)

When running `npx wrangler dev`, a Local Explorer API is available for inspecting and debugging local Workers, bindings, and storage state. The API base URL is printed in the terminal when the dev server starts.

Key endpoints (relative to the dev server URL):

| Endpoint | Description |
|----------|-------------|
| `GET /cdn-cgi/local/explorer/api/local/workers` | List local Workers and their bindings |
| `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces` | List KV namespaces |
| `GET /cdn-cgi/local/explorer/api/d1/database` | List D1 databases |
| `GET /cdn-cgi/local/explorer/api/r2/buckets` | List R2 buckets |
| `GET /cdn-cgi/local/explorer/api/workers/durable_objects/namespaces` | List Durable Object namespaces |
| `GET /cdn-cgi/local/explorer/api/workflows` | List Workflows |
| `POST /cdn-cgi/local/explorer/api/local/observability/query` | Run a read-only SQL query (SELECT/WITH only) over captured request traces and console logs. Tables: `spans`, `logs` (read attributes via `json(attributes)`). Example: `curl -X POST <base>/cdn-cgi/local/explorer/api/local/observability/query -H 'Content-Type: application/json' -d '{"sql":"SELECT service, name, outcome, duration_ms FROM spans WHERE parent_id IS NULL LIMIT 20"}'` |
| `POST /cdn-cgi/local/explorer/api/local/observability/clear` | Clear all captured traces and logs |

If the routes above don't cover what you need, fetch the full OpenAPI schema (large - use only as a last resort): `GET /cdn-cgi/local/explorer/api`

Use the Local Explorer to debug issues by inspecting storage state (KV keys, D1 rows, R2 objects, DO storage), viewing Worker bindings, and querying request traces and logs captured during the dev session.

## Node.js Compatibility

https://developers.cloudflare.com/workers/runtime-apis/nodejs/

## Errors

- **Error 1102** (CPU/Memory exceeded): Retrieve limits from `/workers/platform/limits/`
- **All errors**: https://developers.cloudflare.com/workers/observability/errors/

## Product Docs

Retrieve API references and limits from:
`/kv/` · `/r2/` · `/d1/` · `/durable-objects/` · `/queues/` · `/vectorize/` · `/workers-ai/` · `/agents/`

## Best Practices (conditional)

If the application uses Durable Objects or Workflows, refer to the relevant best practices:

- Durable Objects: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- Workflows: https://developers.cloudflare.com/workflows/build/rules-of-workflows/

## Local staging credentials and supervised recovery

The approved local staging environment file is `~/.config/article-watcher/staging.env`. Its directory must be mode `0700` and the file mode `0600`. Use Node 24 with `--env-file` for authorized staging checks. Check variable presence programmatically and print only variable names and present/absent status. Keep credential values, authorization headers, signed URLs and webhook URLs out of chat, logs, commands and repository files.

The saved variables are `MS_CLIENT_ID`, `MS_TENANT_ID`, `MS_CLIENT_SECRET`, `ARTICLE_WATCHER_STAGING_WP_AUTH` and `TEAMS_WEBHOOK_URL`. Supervised recovery separately requires `ARTICLE_WATCHER_TEAMS_READ_TOKEN` with existing delegated access to the approved Teams channel. Recovery does not use the webhook.

The staging environment file also registers `ARTICLE_WATCHER_TEAMS_READ_TOKEN`; an empty placeholder does not mean a token is available. Before authorized recovery, inject a fresh, short-lived Microsoft Graph token into the process environment using the existing delegated Microsoft 365 session. Disable shell tracing, check only whether the variable is present and nonempty, and unset it after use. Do not save the token in the file or print it.

For an authorized read-only staging preflight, use the documented entry point and report its observed exit status:

```sh
node --env-file="$HOME/.config/article-watcher/staging.env" scripts/external-e2e.mjs --preflight "$HOME/.config/article-watcher/targets.json"
```

A passing runner preflight does not establish current scanner exclusion, staging isolation, SharePoint contents, or Teams message identity and uniqueness. Verify those separately using the runbook.

`~/.config/article-watcher/targets.json` is the staging preflight copy. For one-job recovery, use the original `targets.json` beside the preserved private D1 state under `~/.local/state/article-watcher/<job-id>/`. Compare the files before substituting either path. During VAW-28, the config copy had only the staging fingerprints in `verification`; the original job targets also had the five evidence references. Validate those references against current evidence and never invent missing references.

Normal execution requires the five evidence references. The merged recovery entry point checks staging fingerprints and destination binding. Supervised recovery also requires a separately verified Plane decision, the real human operator's identity in the private receipt, and manual confirmation in a real terminal. The runner does not independently authenticate the Plane decision. Keep job-specific IDs and current approvals in their approved stores and run records, not this file.
