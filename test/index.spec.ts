// Baseline safety tests: no external APIs, WordPress writes, or Cloudflare secrets required.
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker, { isEligibleForScheduledScan, isValidUtcTimestamp, isSupportedFileName, type Env } from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("Article Watcher baseline safety checks", () => {
  it("accepts supported formats but rejects legacy .doc and arbitrary binary files", () => {
    for (const name of ['article.rtf','article.docx','article.md','article.txt','ARTICLE.MD']) {
      expect(isSupportedFileName(name)).toBe(true);
    }
    for (const name of ['article.doc','article.pdf','article.exe','article.rtf.exe']) {
      expect(isSupportedFileName(name)).toBe(false);
    }
  });

  it("answers health requests", async () => {
    const response = await SELF.fetch("https://example.com/");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("article-watcher active");
  });

  it("blocks unauthenticated manual sync", async () => {
    const request = new IncomingRequest("https://example.com/sync");
    const response = await worker.fetch(request, env, createExecutionContext());
    expect(response.status).toBe(401);
  });

  it("blocks unauthenticated setup-subscription", async () => {
    const request = new IncomingRequest("https://example.com/setup-subscription");
    const response = await worker.fetch(request, env, createExecutionContext());
    expect(response.status).toBe(401);
  });

  it("refuses to process pre-activation SharePoint files", () => {
    expect(isEligibleForScheduledScan("2026-11-20T10:00:00Z", "2026-11-20T11:00:00Z")).toBe(false);
    expect(isEligibleForScheduledScan("2026-11-20T12:00:00Z", "2026-11-20T11:00:00Z")).toBe(true);
  });

  it("fails closed when creation timestamps are missing or invalid", () => {
    expect(isValidUtcTimestamp("2026-11-20T12:00:00Z")).toBe(true);
    expect(isEligibleForScheduledScan(undefined, "2026-11-20T11:00:00Z")).toBe(false);
    expect(isEligibleForScheduledScan("not-a-date", "2026-11-20T11:00:00Z")).toBe(false);
  });

  it("scheduled scan is disarmed by default and does not run the pipeline", async () => {
    let queryCount = 0;
    const stubEnv = {
      watcher_state: {
        prepare() {
          queryCount += 1;
          return { all: async () => ({ results: [] }) };
        },
      },
    } as unknown as Env;
    await worker.scheduled({ cron: "*/5 * * * *" } as ScheduledEvent, stubEnv, createExecutionContext());
    expect(queryCount).toBe(1);
  });

  it("requires release 0.4.0 opt-in before an already-armed scheduled scan starts", async () => {
    let queryCount = 0;
    const stubEnv = {
      watcher_state: {
        prepare() {
          queryCount += 1;
          return { all: async () => ({ results: [
            { key: 'auto_scan_enabled', value: '1' },
            { key: 'auto_scan_client_slug', value: 'csn' },
            { key: 'auto_scan_armed_at', value: '2026-11-20T10:44:30.052Z' },
          ] }) };
        },
      },
    } as unknown as Env;
    await worker.scheduled({ cron: "*/5 * * * *" } as ScheduledEvent, stubEnv, createExecutionContext());
    expect(queryCount).toBe(1);
  });


  it("actually runs the scheduled pipeline when release 0.4.0 is explicitly armed", async () => {
    // Regression: v0.4.0 was accidentally gated behind v0.3.0 for Cron
    // while the manual /sync endpoint correctly required v0.4.0.
    // Stop at the first outbound Graph token request; no real APIs are called.
    const graphProbe = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('graph_token_probe'));
    const mockEnv = {
      watcher_state: {
        prepare() {
          return {
            all: async () => ({ results: [
              { key: 'auto_scan_enabled', value: '1' },
              { key: 'baseline_release_authorized', value: '0.4.0' },
              { key: 'auto_scan_client_slug', value: 'csn' },
              { key: 'auto_scan_armed_at', value: '2026-11-20T10:44:30.052Z' },
            ] }),
            bind() { return this; },
            run: async () => ({ success: true }),
          };
        },
      },
      MS_TENANT_ID: 'offline-test-tenant',
      MS_CLIENT_ID: 'offline-test-client',
      MS_CLIENT_SECRET: 'offline-test-secret',
    } as unknown as Env;
    try {
      await expect(worker.scheduled(
        { cron: '*/5 * * * *' } as ScheduledEvent,
        mockEnv,
        createExecutionContext(),
      )).rejects.toThrow('graph_token_probe');
      expect(graphProbe).toHaveBeenCalledTimes(1);
    } finally {
      graphProbe.mockRestore();
    }
  });

  it("requires POST even with a valid admin token for manual /sync", async () => {
    const stubEnv = { WATCHER_ADMIN_TOKEN: 'offline-secret' } as unknown as Env;
    const request = new IncomingRequest('https://example.com/sync', {
      headers: { Authorization: 'Bearer offline-secret' },
    });
    const response = await worker.fetch(request, stubEnv, createExecutionContext());
    expect(response.status).toBe(405);
  });

  it("fails closed on authenticated POST /sync when the new release is not armed", async () => {
    const stubEnv = {
      WATCHER_ADMIN_TOKEN: 'offline-secret',
      watcher_state: {
        prepare() { return { all: async () => ({ results: [{ key:'auto_scan_enabled', value:'0' }] }) }; },
      },
    } as unknown as Env;
    const request = new IncomingRequest('https://example.com/sync', {
      method: 'POST', headers: { Authorization: 'Bearer offline-secret' },
    });
    const response = await worker.fetch(request, stubEnv, createExecutionContext());
    expect(response.status).toBe(409);
    expect((await response.json() as {ok:boolean}).ok).toBe(false);
  });

  it("cannot automatically schedule or publish via a GET approval link", async () => {
    const response = await SELF.fetch("https://example.com/approve?slug=csn&postId=125134&sig=dummy");
    expect(response.status).toBe(410);
  });
});
