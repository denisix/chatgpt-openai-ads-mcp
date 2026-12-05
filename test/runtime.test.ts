// Runtime behaviour: retries, timeouts, idempotency keys, tool hints, read-only mode, output shape.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z, type ZodTypeAny } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { adsRequest } from "../src/lib/ads-client.js";
import { out, restQuery } from "../src/lib/validators.js";
import { registerAllTools } from "../src/tools/index.js";

type Tool = { shape: Record<string, ZodTypeAny>; hints: Record<string, boolean>; cb: (a: unknown) => Promise<unknown> };
function register(): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  const server = new McpServer({ name: "t", version: "0" });
  (server as unknown as { tool: (...a: unknown[]) => void }).tool = (...a: unknown[]) => {
    tools[a[0] as string] = { shape: a[2] as never, hints: (a.length > 4 ? a[3] : {}) as never, cb: a[a.length - 1] as never };
  };
  registerAllTools(server);
  return tools;
}

const res = (status: number, headers: Record<string, string> = {}) => new Response(status < 400 ? '{"id":"x_1"}' : '{"error":{"message":"boom"}}', { status, headers });
let fetchMock: ReturnType<typeof vi.fn>;
/** Queue responses (or errors to reject with); the last one repeats. */
function queue(...items: (Response | Error)[]) {
  let i = 0;
  fetchMock = vi.fn(async () => {
    const it = items[Math.min(i++, items.length - 1)];
    if (it instanceof Error) throw it;
    return it.clone();
  });
  vi.stubGlobal("fetch", fetchMock);
}
/** Run a promise to completion while fast-forwarding retry waits. */
async function settle<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {});
  await vi.runAllTimersAsync();
  return p;
}
const headersOf = (n: number) => Object.fromEntries(new Headers((fetchMock.mock.calls[n] as [string, RequestInit])[1].headers));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENAI_ADS_API_KEY", "sk-test-12345678");
  queue(res(200));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("adsRequest retry", () => {
  const get = () => settle(adsRequest({ method: "GET", path: "/campaigns" }));
  const post = (idempotencyKey?: string) => settle(adsRequest({ method: "POST", path: "/campaigns", body: {}, idempotencyKey }));

  it.each([429, 500, 502, 503, 504])("retries a GET on %i and returns the later success", async (status) => {
    queue(res(status), res(200));
    await expect(get()).resolves.toEqual({ id: "x_1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after 2 retries and keeps the original error fields", async () => {
    queue(res(503));
    const err = await get().catch((e) => e);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err.message).toMatch(/GET \/campaigns failed: 503/);
    expect(err.status).toBe(503);
    expect(err.body).toEqual({ error: { message: "boom" } });
  });

  it.each([400, 401, 403, 404, 409, 422])("never retries %i", async (status) => {
    queue(res(status));
    await expect(get()).rejects.toThrow(new RegExp(`failed: ${status}`));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a POST without an idempotency key", async () => {
    queue(res(503), res(200));
    await expect(post()).rejects.toThrow(/503/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a POST that carries an idempotency key, with the same key", async () => {
    queue(res(503), res(200));
    await expect(post("k1")).resolves.toEqual({ id: "x_1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(headersOf(0)["idempotency-key"]).toBe("k1");
    expect(headersOf(1)["idempotency-key"]).toBe("k1");
  });

  it("waits for Retry-After before retrying", async () => {
    queue(res(429, { "Retry-After": "7" }), res(200));
    const p = adsRequest({ method: "GET", path: "/campaigns" });
    await vi.advanceTimersByTimeAsync(6900);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not wait out a Retry-After over 20s; reports it instead", async () => {
    queue(res(429, { "Retry-After": "120" }), res(200));
    const err = await get().catch((e) => e);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.message).toContain("Retry-After: 120s");
    expect(err.retryAfter).toBe("120");
  });

  it("retries a network error on GET, but not on a keyless POST", async () => {
    queue(new TypeError("fetch failed"), res(200));
    await expect(get()).resolves.toEqual({ id: "x_1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    queue(new TypeError("fetch failed"), res(200));
    await expect(post()).rejects.toThrow(/fetch failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a timeout clearly and does not retry it", async () => {
    queue(new DOMException("The operation was aborted due to timeout", "TimeoutError"), res(200));
    await expect(get()).rejects.toThrow(/GET \/campaigns timed out after 60s/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes a timeout signal to fetch", async () => {
    await get();
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("idempotency keys", () => {
  const camp = { name: "Spring", status: "paused", budget: { lifetime_spend_limit_micros: 1_000_000 } };
  const group = { name: "Group", status: "paused", bidding_config: { billing_event_type: "click" } };
  const ad = { name: "Ad one", status: "paused", creative: { type: "chat_card", title: "Hello", body: "b" } };
  const cases: Record<string, Record<string, unknown>> = {
    create_campaign: camp,
    create_ad_group: { ...group, campaign_id: "c1" },
    create_ad: { ...ad, ad_group_id: "g1" },
    submit_bulk_mutation_job: { operations: [{ operation_id: "o1", type: "campaign.update", target_resource_id: "c1", input: {} }] },
  };
  const run = (tools: Record<string, Tool>, name: string, args: Record<string, unknown>) => settle(tools[name].cb(z.object(tools[name].shape).parse(args)));

  it.each(Object.keys(cases))("%s generates a key when none is given", async (name) => {
    await run(register(), name, cases[name]);
    expect(headersOf(0)["idempotency-key"]).toMatch(/.{8,}/);
  });

  it.each(Object.keys(cases))("%s passes a supplied key through unchanged", async (name) => {
    await run(register(), name, { ...cases[name], idempotency_key: "my-key" });
    expect(headersOf(0)["idempotency-key"]).toBe("my-key");
  });

  it("generates a different key on each call", async () => {
    const tools = register();
    await run(tools, "create_campaign", camp);
    await run(tools, "create_campaign", camp);
    expect(headersOf(0)["idempotency-key"]).not.toBe(headersOf(1)["idempotency-key"]);
  });

  it("hierarchy sends three distinct keys, suffixed when a base key is given", async () => {
    const tools = register();
    await run(tools, "create_campaign_hierarchy", { campaign: camp, ad_group: group, ad });
    const auto = [0, 1, 2].map((n) => headersOf(n)["idempotency-key"]);
    expect(new Set(auto).size).toBe(3);
    expect(auto.every((k) => k && k.length >= 8)).toBe(true);
    queue(res(200));
    await run(tools, "create_campaign_hierarchy", { campaign: camp, ad_group: group, ad, idempotency_key: "base" });
    expect([0, 1, 2].map((n) => headersOf(n)["idempotency-key"])).toEqual(["base-campaign", "base-adgroup", "base-ad"]);
  });

  it("hierarchy reports the IDs already created when a later step fails", async () => {
    const tools = register();
    queue(new Response('{"id":"cmpn_9"}'), res(400));
    const e1 = await run(tools, "create_campaign_hierarchy", { campaign: camp, ad_group: group, ad }).catch((e) => e);
    expect(e1.message).toMatch(/400/);
    expect(e1.message).toContain("cmpn_9");
    expect(e1.message).toContain("archive_campaign");

    queue(new Response('{"id":"cmpn_9"}'), new Response('{"id":"adgrp_9"}'), res(400));
    const e2 = await run(tools, "create_campaign_hierarchy", { campaign: camp, ad_group: group, ad }).catch((e) => e);
    expect(e2.message).toContain("cmpn_9");
    expect(e2.message).toContain("adgrp_9");
  });

  it("hierarchy failing at the first step names no created IDs", async () => {
    queue(res(400));
    const e = await run(register(), "create_campaign_hierarchy", { campaign: camp, ad_group: group, ad }).catch((x) => x);
    expect(e.message).toMatch(/400/);
    expect(e.message).not.toContain("Already created");
  });
});

describe("tool hints and read-only mode", () => {
  const READ = /^(get|list|search|query)_/;

  it("marks every read tool read-only and no write tool", () => {
    const tools = register();
    expect(Object.keys(tools).length).toBe(108);
    for (const [name, t] of Object.entries(tools)) expect([name, t.hints.readOnlyHint === true]).toEqual([name, READ.test(name)]);
    expect(Object.values(tools).filter((t) => t.hints.readOnlyHint).length).toBe(45);
  });

  it("marks destructive tools, and never a read tool", () => {
    const tools = register();
    for (const n of ["archive_campaign", "archive_ad", "delete_lead_sync_subscription", "delete_ad_account_spend_limit_window", "remove_audience_members", "replace_audience_members", "cancel_audience_operation"]) {
      expect([n, tools[n].hints.destructiveHint]).toEqual([n, true]);
    }
    for (const n of ["create_campaign", "update_ad", "pause_ad", "activate_ad"]) expect([n, tools[n].hints.destructiveHint]).toEqual([n, false]);
    for (const [n, t] of Object.entries(tools)) if (t.hints.readOnlyHint) expect([n, t.hints.destructiveHint]).not.toEqual([n, true]);
  });

  it("drops the duplicate poll_audience_operation alias", () => {
    const tools = register();
    expect(tools.poll_audience_operation).toBeUndefined();
    expect(tools.get_audience_operation).toBeDefined();
  });

  it.each(["1", "true", "TRUE", " yes "])("OPENAI_ADS_READ_ONLY=%j registers only read tools", (v) => {
    vi.stubEnv("OPENAI_ADS_READ_ONLY", v);
    const names = Object.keys(register());
    expect(names.length).toBe(45);
    expect(names.filter((n) => !READ.test(n))).toEqual([]);
  });

  it.each(["", "0", "false", "no"])("OPENAI_ADS_READ_ONLY=%j keeps every tool", (v) => {
    vi.stubEnv("OPENAI_ADS_READ_ONLY", v);
    expect(Object.keys(register()).length).toBe(108);
  });

  it("real server lists annotations (SDK accepts the 5-argument form)", () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server);
    const reg = (server as unknown as { _registeredTools: Record<string, { annotations?: Record<string, boolean> }> })._registeredTools;
    expect(reg.list_campaigns.annotations?.readOnlyHint).toBe(true);
    expect(reg.archive_campaign.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(reg).length).toBe(108);
  });
});

describe("output and query helpers", () => {
  it("out() is compact valid JSON", () => {
    const text = out({ a: [1, { b: "x y" }], c: null }).content[0].text;
    expect(text).toBe('{"a":[1,{"b":"x y"}],"c":null}');
    expect(JSON.parse(text)).toEqual({ a: [1, { b: "x y" }], c: null });
  });

  it("restQuery drops null, undefined and blank strings but keeps 0 and false", () => {
    expect(restQuery({ after: "", before: "  ", x: null, y: undefined, limit: 0, flag: false, ids: ["a"], name: "ok" })).toEqual({
      limit: "0",
      flag: "false",
      ids: ["a"],
      name: "ok",
    });
  });

  it("a list tool called with after:\"\" sends no after param", async () => {
    const tools = register();
    await settle(tools.list_campaigns.cb({ after: "", limit: 5 }));
    const url = new URL((fetchMock.mock.calls[0] as [string])[0]);
    expect(url.searchParams.has("after")).toBe(false);
    expect(url.searchParams.get("limit")).toBe("5");
  });
});
