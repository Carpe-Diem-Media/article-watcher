import { unzipSync, strFromU8 } from "fflate";
import { extractRtfText, parseAdvertorial, buildArticleHtml, type ParsedAdvertorial, type EditorialSuggestions } from "./article-content";
import { runArticlePipeline } from "./article-pipeline";
import { isSupportedArticleFile } from "./pipeline-utils";
import { buildAcfPromotionPhp } from './promo-wordpress';
import type { PromotionSpec } from './promo-cta';

export interface Env {
	AI: Ai;
	watcher_state: D1Database;
	DRIVE_ID: string;
	MS_TENANT_ID: string;
	MS_CLIENT_ID: string;
	MS_CLIENT_SECRET: string;
	GRAPH_CLIENT_STATE: string;
	TEAMS_WEBHOOK_URL: string;
	WATCHER_ADMIN_TOKEN: string;
}

export interface ClientConfig {
	company_slug: string;
	company_name: string;
	wp_site_url: string;
	novamira_mcp_url: string;
	wp_auth_header: string;
	default_category_id: number;
	style_notes: string | null;
	request_redirect?: 'error';
}

export interface FormattedArticle {
    title: string;
    excerpt: string;
    content_html: string;
    suggested_publish_iso: string;
    focus_keyword: string;
    /** Visible in Teams and WordPress; no silent AI failures. */
    editorial_status: "ai_metadata_edited" | "deterministic_fallback" | "approved_canonical" | "editorial_draft";
}

const AUTOMATED_WORKFLOW_FOLDER_ID = "01LCOY4GWJN6DHJ2ZZWJG32E6AOSE2LG2B";

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// Administrative operations must not be publicly callable.
		if (url.pathname === "/setup-subscription" || url.pathname === "/sync") {
			if (!env.WATCHER_ADMIN_TOKEN || !hasValidAdminToken(request, env.WATCHER_ADMIN_TOKEN)) {
				return new Response("Unauthorized", { status: 401 });
			}
		}

		if (url.pathname === "/setup-subscription") {
			const workerOrigin = url.origin;
			await env.watcher_state
				.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('worker_origin', ?)")
				.bind(workerOrigin)
				.run();

			const sub = await ensureGraphSubscription(env, workerOrigin);
			return Response.json({ status: "subscribed", subscription: sub });
		}

		if (url.pathname === "/sync") {
            // Fail closed on manual sync as well; deploy alone cannot trigger WP/Graph writes.
            if (request.method !== 'POST') return new Response('POST required', {status: 405});
            if (!await isReleaseArmed(env)) return Response.json({ok:false,error:'Release v0.4.0 not armed'}, {status:409});
			// The old `reset=1` erased all idempotency records and could create duplicate posts.
			if (url.searchParams.has("reset")) {
				return Response.json({ ok: false, error: "Bulk reset is disabled for safety" }, { status: 400 });
			}
            // Apply the SAME one-client, post-activation, one-file constraints as Cron.
            // An authenticated manual request must never broaden scope to other customers.
            const arm = await env.watcher_state.prepare(
                "SELECT value FROM sync_state WHERE key='auto_scan_armed_at'"
            ).first<{value:string}>();
            if (!isValidUtcTimestamp(arm?.value)) return Response.json({ok:false,error:'Invalid arm timestamp'}, {status:409});
			const summary = await processDeltaChanges(env, {
                companySlug: 'csn', createdAfterUtc: arm.value, maxFiles: 1,
            });
			return Response.json(summary, { status: summary.ok ? 200 : 502 });
		}

		if (url.pathname === "/webhook") {
			const validationToken = url.searchParams.get("validationToken");
			if (validationToken) {
				return new Response(validationToken, {
					status: 200,
					headers: { "Content-Type": "text/plain" },
				});
			}

			if (request.method === "POST") {
				const body = (await request.json().catch(() => null)) as {
					value?: Array<{ clientState?: string }>;
				} | null;

				const notifications = body?.value ?? [];
				const valid = notifications.some((n) => n.clientState === env.GRAPH_CLIENT_STATE);

				if (!valid) {
					return new Response("Invalid clientState", { status: 401 });
				}

				// Diagnostic baseline: acknowledge valid Graph notifications but do not run
				// potentially multi-minute AI and WordPress writes in a 30-second waitUntil window.
				// Manual, authenticated /sync is the only processing entry point until durability is added.
				console.log("Valid Graph notification received; automatic processing is disabled in baseline test mode");
				return new Response("Accepted (manual processing only)", { status: 202 });
			}
		}

		// Disabled until an authenticated, POST-only approval state machine is implemented.
		// The previous GET handler immediately scheduled publication, contrary to the draft-only goal.
		if (url.pathname === "/approve") {
			return new Response("Scheduling is disabled. Review the draft in WordPress.", { status: 410 });
		}

		return new Response("article-watcher active", { status: 200 });
	},

	// Cron is intentionally the only unattended processing path for this baseline.
	// The webhook still only acknowledges notifications (no 30-second waitUntil work).
	async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
		if (event.cron !== "*/5 * * * *") return;

		const config = await env.watcher_state
			.prepare("SELECT key, value FROM sync_state WHERE key IN ('auto_scan_enabled', 'auto_scan_client_slug', 'auto_scan_armed_at', 'baseline_release_authorized')")
			.all<{ key: string; value: string }>();
		const settings = Object.fromEntries((config.results || []).map((row) => [row.key, row.value]));

		// Fail closed: no scans, AI tokens, or WordPress writes until explicitly armed.
		// New release must be explicitly approved before a previously armed scan can run.
        if (settings.auto_scan_enabled !== "1" || settings.baseline_release_authorized !== "0.4.0") {
			console.log("Article Watcher scheduled scan: disarmed; nothing to process");
			return;
		}
		if (settings.auto_scan_client_slug !== "csn" || !isValidUtcTimestamp(settings.auto_scan_armed_at)) {
			throw new Error("Automatic scan config invalid: CSN allowlist and UTC arm timestamp required");
		}

        const runAt = new Date().toISOString();
        let summaryPersisted = false;
        try {
			const result = await processDeltaChanges(env, {
				companySlug: settings.auto_scan_client_slug,
				createdAfterUtc: settings.auto_scan_armed_at,
				maxFiles: 1,
			});
			await env.watcher_state.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('auto_scan_last_run_at', ?)")
				.bind(runAt).run();
            // Persist a bounded structured outcome for post-run diagnosis without querying log retention.
            await env.watcher_state.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('auto_scan_last_status', ?)")
                .bind(result.status).run();
            // Preserve valid JSON: bound the number of entries, not the serialized text.
            const persistedSummary = {
                runAt,
                status: result.status,
                discoveredCount: result.discoveredCount,
                attemptedCount: result.attemptedCount,
                processedCount: result.processedCount,
                skippedCount: result.skippedCount,
                failedCount: result.failedCount,
                skipReasons: result.skipReasons,
                skipped: result.skipped.slice(0, 10),
                results: result.results.slice(0, 10),
            };
            await env.watcher_state.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('auto_scan_last_summary_json', ?)")
                .bind(JSON.stringify(persistedSummary)).run();
            summaryPersisted = true;
            console.log("Article Watcher cron summary", JSON.stringify(result));
			if (!result.ok) throw new Error("Scheduled article processing failed; inspect D1 article_claims and Worker logs");
        } catch (error) {
            console.error('Scheduled Article Watcher failed:', String(error));
            await env.watcher_state.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('auto_scan_last_status', 'failed')").run();
            // A fatal error (e.g. Graph auth) happens before processDeltaChanges returns a summary.
            // Persist its failure without overwriting a richer summary already written above.
            if (!summaryPersisted) {
                const failedSummary = { runAt, status: 'failed', step: 'scheduled_exception', error: String(error).slice(0, 240) };
                await env.watcher_state.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('auto_scan_last_summary_json', ?)")
                    .bind(JSON.stringify(failedSummary)).run();
            }
            throw error;
        }
	},
};

function hasValidAdminToken(request: Request, secret: string): boolean {
	const provided = request.headers.get("Authorization") || "";
	return provided === `Bearer ${secret}`;
}

export async function getGraphToken(env: Env): Promise<string> {
	const params = new URLSearchParams({
		client_id: env.MS_CLIENT_ID,
		client_secret: env.MS_CLIENT_SECRET,
		scope: "https://graph.microsoft.com/.default",
		grant_type: "client_credentials",
	});

	const res = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: params.toString(),
	});

	if (!res.ok) {
		throw new Error(`Entra token failed: ${res.status} ${await res.text()}`);
	}

	const data = (await res.json()) as { access_token: string };
	return data.access_token;
}

async function ensureGraphSubscription(env: Env, workerOrigin: string) {
	const token = await getGraphToken(env);
	const expirationDateTime = new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString();

	const res = await fetch("https://graph.microsoft.com/v1.0/subscriptions", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			changeType: "updated",
			notificationUrl: `${workerOrigin}/webhook`,
			resource: `/drives/${env.DRIVE_ID}/root`,
			expirationDateTime,
			clientState: env.GRAPH_CLIENT_STATE,
		}),
	});

	return res.json();
}

/** Scope unattended scans to one customer and files uploaded after arming. */
export interface ScanOptions {
    companySlug?: string;
    createdAfterUtc?: string;
    maxFiles?: number;
}

/** Formats actually supported by this Worker; legacy binary .doc is not text. */
export function isSupportedFileName(fileName: string): boolean {
    return isSupportedArticleFile(fileName);
}

/** Aggregated per-run diagnostics. Skipped files are not failed attempts. */
export interface ScanSummary {
    ok: boolean;
    status: 'completed' | 'completed_no_changes' | 'failed';
    elapsedMs: number;
    discoveredCount: number;
    attemptedCount: number;
    processedCount: number;
    skippedCount: number;
    skipReasons: Record<string, number>;
    skipped: Array<{ file: string; reason: string }>;
    failedCount: number;
    debug: Array<Record<string, unknown>>;
    results: Array<Record<string, unknown>>;
}

export function isValidUtcTimestamp(input: unknown): input is string {
	return typeof input === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input) && Number.isFinite(Date.parse(input));
}

export function isEligibleForScheduledScan(fileCreatedAt: unknown, armedAt: unknown): boolean {
	return isValidUtcTimestamp(fileCreatedAt) && isValidUtcTimestamp(armedAt) && Date.parse(fileCreatedAt) > Date.parse(armedAt);
}

/**
 * Process the durable v0.4.0 ingestion pipeline. Direct callers must still obey
 * the release gate; the HTTP and scheduled entry points enforce it separately.
 */
export async function processDeltaChanges(env: Env, options: ScanOptions = {}): Promise<ScanSummary> {
    return runArticlePipeline(env, options, {
        graphToken: getGraphToken,
        extract: downloadAndExtractText,
        async format(env, client, fileName, content) {
            const source = parseAdvertorial(content);
            console.log(`Parsed ${fileName}: ${source.sections.length} sections`);
            return rewriteArticleWithWorkersAI(env, client, fileName, source);
        },
        createDraft: createDraftViaNovamira,
        attachImage: attachFeaturedImageViaNovamira,
        writePromotion: writePromotionViaNovamira,
        notify: sendTeamsAdaptiveCard,
    });
}

async function isReleaseArmed(env: Env): Promise<boolean> {
    const rows = await env.watcher_state.prepare(
        "SELECT key,value FROM sync_state WHERE key IN ('auto_scan_enabled','baseline_release_authorized','auto_scan_client_slug','auto_scan_armed_at')"
    ).all<{key:string;value:string}>();
    const settings = Object.fromEntries((rows.results||[]).map(r=>[r.key,r.value]));
    return settings.auto_scan_enabled==='1' && settings.baseline_release_authorized==='0.4.0' &&
        settings.auto_scan_client_slug==='csn' && isValidUtcTimestamp(settings.auto_scan_armed_at);
}

async function downloadAndExtractText(
	token: string,
	driveId: string,
	itemId: string,
	fileName: string
): Promise<string> {
	const res = await fetch(
		`https://graph.microsoft.com/v1.0/drives/${driveId}/items/${itemId}/content`,
		{ headers: { Authorization: `Bearer ${token}` } }
	);

	if (!res.ok) {
		throw new Error(`Download failed for ${fileName}: ${res.status}`);
	}

	const lower = fileName.toLowerCase();

	if (lower.endsWith(".docx")) {
		const buf = new Uint8Array(await res.arrayBuffer());
		const files = unzipSync(buf);
		const docXmlBytes = files["word/document.xml"];
		if (!docXmlBytes) throw new Error("Missing word/document.xml in .docx");

		const xml = strFromU8(docXmlBytes);
		return xml
			.replace(/<\/w:p>/g, "\n\n")
			.replace(/<[^>]+>/g, "")
			.replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&quot;/g, '"')
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	}

	if (lower.endsWith(".rtf")) {
		const rtf = await res.text();
        return extractRtfText(rtf);
	}

	return res.text();
}

/**
 * Edit only short metadata fields via AI. The body is assembled deterministically
 * from extracted sections; this avoids asking an LLM to return 600+ words inside
 * one JSON string (which failed with a truncated response in the live test).
 *
 * If the model fails, create a *draft* using source wording and explicitly mark
 * the article as needing manual editorial work. Never silently claim AI success.
 */
export async function rewriteArticleWithWorkersAI(
    env: Env,
    client: ClientConfig,
    fileName: string,
    parsed: ParsedAdvertorial
): Promise<FormattedArticle> {
    const tomorrowSast = new Date(Date.now() + 24 * 60 * 60 * 1000)
        .toISOString().slice(0, 10);
    const suggested_publish_iso = `${tomorrowSast}T09:00:00+02:00`;
    let suggestions: EditorialSuggestions | undefined;
    let editorial_status: FormattedArticle["editorial_status"] = "deterministic_fallback";
    const model = "@cf/meta/llama-3.1-8b-instruct-fast";

    try {
        const input = {
            headline: parsed.headline,
            excerpt: parsed.summary,
            headings: parsed.sections.map(section => section.heading),
            seoKeywords: parsed.seoKeywords.slice(0, 5),
        };
        const result = (await env.AI.run(model, {
            messages: [
                {
                    role: "system",
                    content: `You are a senior Afrikaans editor for a South African publication. Fix ONLY obvious spelling and grammar errors in the supplied title, excerpt and ALL supplied headings. Preserve company names, facts and exact language. Never invent claims. Respond with one compact JSON object with keys title, excerpt, headings (an array with EXACTLY one item per input heading, same order), and focus_keyword. No HTML, explanations, or body text. Client style: ${(client.style_notes || "Natural, correct Afrikaans").slice(0, 500)}`,
                },
                { role: "user", content: JSON.stringify(input) },
            ],
            max_tokens: Math.min(1700, 500 + 95 * parsed.sections.length),
            response_format: {
                type: "json_schema",
                json_schema: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        excerpt: { type: "string" },
                        headings: { type: "array", items: { type: "string" } },
                        focus_keyword: { type: "string" },
                    },
                    required: ["title", "excerpt", "headings", "focus_keyword"],
                },
            },
        })) as { response?: EditorialSuggestions | string };

        const parsedResult: unknown = typeof result.response === "object" && result.response !== null
            ? result.response
            : JSON.parse(String(result.response || "{}").replace(/^```json\s*|\s*```$/g, "").trim());
        const fields = ["title", "excerpt", "focus_keyword"] as const;
        if (!parsedResult || typeof parsedResult !== "object" || !fields.every(key => {
            const value = (parsedResult as Record<string, unknown>)[key];
            return typeof value === "string" && value.trim().length > 0 && value.length <= (key === "excerpt" ? 600 : 180) && !/[<>]/.test(value);
        })) throw new Error("AI metadata failed field validation");
        const headingValues = (parsedResult as Record<string, unknown>).headings;
        if (!Array.isArray(headingValues) || headingValues.length !== parsed.sections.length ||
            !headingValues.every((heading: unknown) =>
                typeof heading === "string" && heading.trim().length > 0 &&
                heading.length <= 180 && !/[<>]/.test(heading))) {
            throw new Error("AI metadata failed heading-count/content validation");
        }
        suggestions = parsedResult as EditorialSuggestions;
        editorial_status = "ai_metadata_edited";
    } catch (error) {
        console.warn(`AI metadata unavailable for ${fileName}; using source text and requiring human review:`, String(error).slice(0, 160));
    }

    const content_html = buildArticleHtml(parsed, suggestions);
    if (content_html.length < 200 || !content_html.includes("<!-- wp:heading -->")) {
        throw new Error("Deterministic Gutenberg content failed validation");
    }
    console.log(`Article format result: sections=${parsed.sections.length}, chars=${content_html.length}, editorial_status=${editorial_status}`);
    return {
        title: (suggestions?.title || parsed.headline).replace(/[.\s]+$/, ""),
        excerpt: suggestions?.excerpt || parsed.summary,
        content_html,
        suggested_publish_iso,
        focus_keyword: suggestions?.focus_keyword || parsed.seoKeywords[0] || parsed.headline,
        editorial_status,
    };
}

/**
 * Performs Streamable HTTP MCP initialization to obtain Mcp-Session-Id,
 * then executes a WordPress ability via mcp-adapter-execute-ability.
 */
export async function executeNovamiraAbility(
	client: ClientConfig,
	abilityName: string,
	parameters: Record<string, unknown>,
	request: typeof fetch = fetch
): Promise<unknown> {
	const baseHeaders: Record<string, string> = {
		Authorization: client.wp_auth_header,
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"User-Agent": "ArticleWatcher-Worker/1.0",
	};

	const initRes = await request(client.novamira_mcp_url, {
		redirect: client.request_redirect,
		method: "POST",
		headers: baseHeaders,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "article-watcher", version: "1.0.0" },
			},
		}),
	});

	if (!initRes.ok) {
		throw new Error(`Novamira MCP initialize failed (${initRes.status}): ${await initRes.text()}`);
	}

	const sessionId = initRes.headers.get("mcp-session-id");
	const callHeaders = sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : baseHeaders;

	const execRes = await request(client.novamira_mcp_url, {
		redirect: client.request_redirect,
		method: "POST",
		headers: callHeaders,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "mcp-adapter-execute-ability",
				arguments: {
					ability_name: abilityName,
					parameters,
				},
			},
		}),
	});

	if (!execRes.ok) {
		throw new Error(`Novamira ability ${abilityName} failed (${execRes.status}): ${await execRes.text()}`);
	}

	return execRes.json();
}

export async function createDraftViaNovamira(
	client: ClientConfig,
	article: FormattedArticle,
	sourceFileId: string,
	sourceETag: string
): Promise<number> {
	const b64 = (str: string): string => {
		const bytes = new TextEncoder().encode(str);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 8192) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
		}
		return btoa(binary);
	};

	const phpCode = `
$title = base64_decode('${b64(article.title)}');
$content = base64_decode('${b64(article.content_html)}');
$excerpt = base64_decode('${b64(article.excerpt)}');
$focus_kw = base64_decode('${b64(article.focus_keyword)}');
$publish_iso = base64_decode('${b64(article.suggested_publish_iso)}');
$source_file_id = base64_decode('${b64(sourceFileId)}');
$source_etag = base64_decode('${b64(sourceETag)}');
$editorial_status = base64_decode('${b64(article.editorial_status)}');

// Prevent duplicate WordPress drafts if Teams notification or D1 commit fails after insert.
// A revised SharePoint document requires explicit editorial reconciliation; never overwrite edits.
$existing = get_posts([
  'post_type' => 'post',
  'post_status' => ['draft', 'pending', 'future', 'private', 'publish'],
  'posts_per_page' => 1,
  'fields' => 'ids',
  'meta_key' => '_article_watcher_source_file_id',
  'meta_value' => $source_file_id,
]);
if (!empty($existing)) {
  $existing_id = (int) $existing[0];
  $existing_etag = (string) get_post_meta($existing_id, '_article_watcher_source_etag', true);
  if ($existing_etag !== $source_etag) {
    return ['error' => 'Source file has a new version; manual review required before updating existing draft #' . $existing_id];
  }
  return ['post_id' => $existing_id];
}

$ts = strtotime($publish_iso);
$post_date = $ts ? date('Y-m-d H:i:s', $ts) : current_time('mysql');
$post_date_gmt = $ts ? gmdate('Y-m-d H:i:s', $ts) : current_time('mysql', 1);

$category_id = ${Number(client.default_category_id)};
if (!term_exists($category_id, 'category')) {
  return ['error' => 'Configured category ' . $category_id . ' does not exist in WordPress'];
}

$post_id = wp_insert_post([
	'post_title'    => $title,
	'post_content'  => $content,
	'post_excerpt'  => $excerpt,
	'post_status'   => 'draft',
	'post_type'     => 'post',
	'post_category' => [${Number(client.default_category_id || 1)}],
	'post_date'     => $post_date,
	'post_date_gmt' => $post_date_gmt,
	'meta_input'    => [
		'_article_watcher_source_file_id' => $source_file_id,
		'_article_watcher_source_etag' => $source_etag,
        '_article_watcher_editorial_status' => $editorial_status,
	],
], true);

if (is_wp_error($post_id)) {
	return ['error' => $post_id->get_error_message()];
}

update_post_meta($post_id, '_yoast_wpseo_focuskw', $focus_kw);
update_post_meta($post_id, '_yoast_wpseo_metadesc', $excerpt);

return ['post_id' => (int) $post_id];
`.trim();

	const res = (await executeNovamiraAbility(client, "novamira/execute-php", {
		code: phpCode,
	})) as {
		result?: {
			structuredContent?: {
				data?: { return_value?: { post_id?: number; error?: string } };
				result?: { post_id?: number; error?: string };
			};
			content?: Array<{ text?: string }>;
		};
	};

	const structuredResult =
		res?.result?.structuredContent?.data?.return_value ??
		res?.result?.structuredContent?.result;
	if (structuredResult?.error) throw new Error(`WordPress draft error: ${structuredResult.error}`);
	const directId = structuredResult?.post_id;
	if (directId) return Number(directId);

	const text = res?.result?.content?.[0]?.text;
	if (text) {
		const parsed = JSON.parse(text);
		const nestedId =
			parsed?.data?.return_value?.post_id ??
			parsed?.result?.post_id ??
			parsed?.post_id;
		if (nestedId) return Number(nestedId);
	}

	throw new Error(`Could not extract post_id from Novamira response: ${JSON.stringify(res)}`);
}

/** Native WordPress media side-load, keyed to source image ID/eTag for retry idempotency.
 * The image bytes come from the validated SharePoint Graph download, never an arbitrary URL.
 * Keep the media cap low because MCP execute-php transmits base64 in its request body.
 */
export async function attachFeaturedImageViaNovamira(
    client: ClientConfig, postId: number, sourceImageId: string, sourceETag: string,
    filename: string, bytes: Uint8Array
): Promise<number> {
    if (!Number.isSafeInteger(postId) || postId <= 0) throw new Error('Invalid post ID for featured image');
    const b64Text = (value: string): string => {
        const raw = new TextEncoder().encode(value);
        let binary = '';
        for (let i=0; i<raw.length; i+=8192) binary += String.fromCharCode(...raw.subarray(i,i+8192));
        return btoa(binary);
    };
    let encodedBytes = '';
    for (let i=0; i<bytes.length; i+=8192) encodedBytes += String.fromCharCode(...bytes.subarray(i,i+8192));
    const base64Bytes = btoa(encodedBytes);
    const php = `
$post_id = ${postId};
$source_image_id = base64_decode('${b64Text(sourceImageId)}', true);
$source_image_etag = base64_decode('${b64Text(sourceETag)}', true);
$filename = sanitize_file_name(base64_decode('${b64Text(filename)}', true));
$raw = base64_decode('${base64Bytes}', true);
if (!$raw || strlen($raw) > 3145728) return ['error' => 'Invalid or oversized image'];
if (get_post_type($post_id) !== 'post' || get_post_status($post_id) !== 'draft') {
  return ['error' => 'Featured image only allowed on an existing article draft'];
}
$current_thumbnail = (int) get_post_thumbnail_id($post_id);
if ($current_thumbnail > 0) {
  $current_source = (string) get_post_meta($current_thumbnail, '_article_watcher_source_image_id', true);
  if ($current_source !== $source_image_id) {
    return ['error' => 'Post already has a different featured image; manual review required'];
  }
}
$existing = get_posts([
  'post_type' => 'attachment', 'post_status' => 'inherit', 'posts_per_page' => 1,
  'fields' => 'ids', 'meta_key' => '_article_watcher_source_image_id',
  'meta_value' => $source_image_id,
]);
if (!empty($existing)) {
  $attachment_id = (int) $existing[0];
  if ((string) get_post_meta($attachment_id, '_article_watcher_source_image_etag', true) !== $source_image_etag) {
    return ['error' => 'Previously imported image changed; manual review required'];
  }
  if ((int) get_post_thumbnail_id($post_id) !== $attachment_id) set_post_thumbnail($post_id, $attachment_id);
  if ((int) get_post_thumbnail_id($post_id) !== $attachment_id) return ['error' => 'Could not restore featured image'];
  return ['attachment_id' => $attachment_id];
}
require_once ABSPATH . 'wp-admin/includes/file.php';
require_once ABSPATH . 'wp-admin/includes/media.php';
require_once ABSPATH . 'wp-admin/includes/image.php';
$tmp = wp_tempnam($filename);
if (!$tmp || file_put_contents($tmp, $raw) !== strlen($raw)) return ['error' => 'Could not stage image for media import'];
try {
  $image_info = @getimagesize($tmp);
  $allowed = ['image/jpeg','image/png','image/webp'];
  if (!$image_info || !in_array($image_info['mime'], $allowed, true)) return ['error' => 'Not a valid supported image'];
  $checked = wp_check_filetype_and_ext($tmp, $filename);
  if (!$checked['type'] || $checked['type'] !== $image_info['mime']) return ['error' => 'Image MIME mismatch'];
  $attachment_id = media_handle_sideload([
    'name' => $filename,
    'tmp_name' => $tmp,
    'size' => strlen($raw),
    'type' => $image_info['mime'],
    'error' => 0,
  ], $post_id, null, ['post_status' => 'inherit']);
  if (is_wp_error($attachment_id)) return ['error' => $attachment_id->get_error_message()];
  update_post_meta($attachment_id, '_article_watcher_source_image_id', $source_image_id);
  update_post_meta($attachment_id, '_article_watcher_source_image_etag', $source_image_etag);
  if (!set_post_thumbnail($post_id, $attachment_id) && (int) get_post_thumbnail_id($post_id) !== (int) $attachment_id) {
    return ['error' => 'Failed to set featured image'];
  }
  update_post_meta($post_id, '_article_watcher_featured_image_source_id', $source_image_id);
  return ['attachment_id' => (int) $attachment_id];
} finally {
  if (file_exists($tmp)) @unlink($tmp);
}
`.trim();
    const response = (await executeNovamiraAbility(client, 'novamira/execute-php', {code:php})) as {
        result?: {structuredContent?: {data?: {return_value?: {attachment_id?: number;error?: string}};
            result?: {attachment_id?: number;error?: string}};
            content?: Array<{text?:string}>};
    };
    const result = response?.result?.structuredContent?.data?.return_value ??
        response?.result?.structuredContent?.result;
    if (result?.error) throw new Error(`WordPress media error: ${result.error}`);
    const id = Number(result?.attachment_id);
    if (Number.isSafeInteger(id) && id > 0) return id;
    const text = response?.result?.content?.[0]?.text;
    if (text) {
        const obj = JSON.parse(text) as {data?:{return_value?:{attachment_id?:number;error?:string}};
            result?:{attachment_id?:number;error?:string};attachment_id?:number;error?:string};
        const data = obj.data?.return_value ?? obj.result ?? obj;
        if (data.error) throw new Error(`WordPress media error: ${data.error}`);
        const parsedId = Number(data.attachment_id);
        if (Number.isSafeInteger(parsedId) && parsedId > 0) return parsedId;
    }
    throw new Error('WordPress media response did not confirm an attachment ID');
}

/** ACF CTA writer uses the same authenticated WordPress route as existing draft/media stages. */
export async function writePromotionViaNovamira(client: ClientConfig, postId: number,
    sourceFileId: string, sourceETag: string, promotion: PromotionSpec,
    attachmentId: number | null): Promise<void> {
    const php = buildAcfPromotionPhp(postId, sourceFileId, sourceETag, promotion, attachmentId);
    const response = (await executeNovamiraAbility(client, 'novamira/execute-php', {code:php})) as {
      result?: { structuredContent?: {data?: {return_value?: {promo_status?:string;error?:string}};
                 result?: {promo_status?:string;error?:string}};
                 content?: Array<{text?:string}> };
    };
    let data = response?.result?.structuredContent?.data?.return_value ??
      response?.result?.structuredContent?.result;
    if (!data && response?.result?.content?.[0]?.text) {
      const decoded = JSON.parse(response.result.content[0].text) as {
        data?:{return_value?:{promo_status?:string;error?:string}};
        result?:{promo_status?:string;error?:string};promo_status?:string;error?:string
      };
      data = decoded.data?.return_value ?? decoded.result ?? decoded;
    }
    if (data?.error) throw new Error(`WordPress ACF CTA error: ${data.error}`);
    if (data?.promo_status !== 'written') throw new Error('WordPress did not confirm ACF CTA fields');
}

export async function sendTeamsAdaptiveCard(
	env: Env,
	client: ClientConfig,
	fileName: string,
	postId: number,
	article: FormattedArticle,
    mediaMessage = '',
    promoMessage = ''
): Promise<void> {
	const editUrl = `${client.wp_site_url}/wp-admin/post.php?post=${postId}&action=edit`;
	const editorialQa = {
        editorial_draft: "Editorial draft awaiting editor review",
		ai_metadata_edited: "AI edited metadata; body preserved from source",
		deterministic_fallback: "AI unavailable: source wording, manual editing required",
		approved_canonical: "Approved canonical package; WordPress editorial scheduling pending",
	}[article.editorial_status];

	const cardPayload = {
		type: "message",
		attachments: [
			{
				contentType: "application/vnd.microsoft.card.adaptive",
				content: {
					$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
					type: "AdaptiveCard",
					version: "1.4",
					body: [
						{
							type: "TextBlock",
							size: "Medium",
							weight: "Bolder",
							text: `New WordPress Draft Ready — ${client.company_name}`,
						},
						{
							type: "FactSet",
							facts: [
								{ title: "Article Title:", value: article.title },
								{ title: "Source File:", value: fileName },
								{ title: "WP Post ID:", value: `#${postId}` },
								{ title: "Target Slot:", value: article.suggested_publish_iso },
                                { title: "Editorial QA:", value: editorialQa },
                                { title: "Featured Image:", value: mediaMessage || "Not verified" },
                                ...(article.editorial_status === "editorial_draft" ? [] :
                                    [{ title: "ACF Promotional CTA:", value: promoMessage || "Not verified" }]),
							],
						},
						{
							type: "TextBlock",
							text: article.excerpt,
							wrap: true,
							isSubtle: true,
						},
					],
					actions: [
						{
							type: "Action.OpenUrl",
							title: "Review Draft in WordPress",
							url: editUrl,
						},
					],
				},
			},
		],
	};

	const res = await fetch(env.TEAMS_WEBHOOK_URL, {
		redirect: client.request_redirect,
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(cardPayload),
	});
	if (!res.ok) {
		throw new Error(`Teams notification failed: HTTP ${res.status}`);
	}
}
