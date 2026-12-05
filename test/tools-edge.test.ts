// Positive / negative / edge tests for tool input schemas and the requests they send.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z, type ZodTypeAny } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../src/tools/index.js";

type Tool = { shape: Record<string, ZodTypeAny>; cb: (a: unknown) => Promise<unknown> };
const tools: Record<string, Tool> = {};
{
  const server = new McpServer({ name: "t", version: "0" });
  (server as unknown as { tool: (...a: unknown[]) => void }).tool = (...a: unknown[]) => {
    tools[a[0] as string] = { shape: a[2] as never, cb: a[a.length - 1] as never };
  };
  registerAllTools(server);
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubEnv("OPENAI_ADS_API_KEY", "sk-test-12345678");
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Validate like the MCP SDK does, then run the handler. */
async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tools[name].shape).parse(args);
  await tools[name].cb(parsed);
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return { url: new URL(url), method: init.method, body: init.body ? JSON.parse(init.body as string) : undefined };
}
const ok = (name: string, args: Record<string, unknown>) => z.object(tools[name].shape).safeParse(args).success;

describe("create_campaign", () => {
  const base = { name: "Spring", status: "paused", budget: { lifetime_spend_limit_micros: 1_000_000 } };

  it("sends excluded_locations with countries and full location items", async () => {
    const targeting = {
      excluded_locations: { countries: ["CA"], include: [{ id: "geo_1", name: "Quebec", type: "region", country_code: "CA", region_code: "QC" }] },
    };
    const { body } = await call("create_campaign", { ...base, targeting });
    expect(body.targeting).toEqual(targeting);
  });

  it("accepts targeting: null and platforms: null", () => {
    expect(ok("create_campaign", { ...base, targeting: null })).toBe(true);
    expect(ok("create_campaign", { ...base, targeting: { platforms: null } })).toBe(true);
  });

  it("rejects a location item without id and more than 2500 locations", () => {
    expect(ok("create_campaign", { ...base, targeting: { excluded_locations: { include: [{ name: "x" }] } } })).toBe(false);
    const many = Array.from({ length: 2501 }, (_, i) => ({ id: `g${i}` }));
    expect(ok("create_campaign", { ...base, targeting: { locations: { include: many } } })).toBe(false);
    expect(ok("create_campaign", { ...base, targeting: { locations: { include: many.slice(0, 2500) } } })).toBe(true);
  });

  it("requires status (spec-required)", () => {
    const { status: _omit, ...noStatus } = base;
    expect(ok("create_campaign", noStatus)).toBe(false);
  });
});

describe("update_campaign", () => {
  it("does not send fields the update endpoint lacks", async () => {
    const { body } = await call("update_campaign", { campaign_id: "cmpn_1", name: "Renamed", bidding_type: "clicks", objective: "reach", billing_event_type: "click" });
    expect(body).toEqual({ name: "Renamed" });
  });
});

describe("list_ad_accounts", () => {
  it("sends limit/after/before", async () => {
    const { url } = await call("list_ad_accounts", { limit: 500, after: "a1" });
    expect(url.searchParams.get("limit")).toBe("500");
    expect(url.searchParams.get("after")).toBe("a1");
  });

  it("rejects limit outside 1–500", () => {
    expect(ok("list_ad_accounts", { limit: 0 })).toBe(false);
    expect(ok("list_ad_accounts", { limit: 501 })).toBe(false);
    expect(ok("list_ad_accounts", { limit: 1 })).toBe(true);
  });
});

describe("patch_product_feed_products", () => {
  const product = {
    id: "p1",
    variants: [{ id: "v1", title: "Red / M", price: { amount: 1999, currency: "USD" }, availability: { available: true, status: "in_stock" } }],
  };

  it("sends the spec shape (id + variants)", async () => {
    const { method, url, body } = await call("patch_product_feed_products", { feed_id: "feed_1", products: [product] });
    expect(method).toBe("PATCH");
    expect(url.pathname).toBe("/v1/feeds/feed_1/products");
    expect(body).toEqual({ products: [product] });
  });

  it("accepts a variant with only id, and amount 0", () => {
    expect(ok("patch_product_feed_products", { feed_id: "f", products: [{ id: "p", variants: [{ id: "v" }] }] })).toBe(true);
    expect(ok("patch_product_feed_products", { feed_id: "f", products: [{ id: "p", variants: [{ id: "v", price: { amount: 0, currency: "EUR" } }] }] })).toBe(true);
  });

  it.each([
    ["no products", { products: [] }],
    ["no variants", { products: [{ id: "p", variants: [] }] }],
    ["empty product id", { products: [{ id: "", variants: [{ id: "v" }] }] }],
    ["variant without id", { products: [{ id: "p", variants: [{ title: "t" }] }] }],
    ["negative amount", { products: [{ id: "p", variants: [{ id: "v", price: { amount: -1, currency: "USD" } }] }] }],
    ["fractional amount", { products: [{ id: "p", variants: [{ id: "v", price: { amount: 1.5, currency: "USD" } }] }] }],
    ["2-letter currency", { products: [{ id: "p", variants: [{ id: "v", price: { amount: 1, currency: "US" } }] }] }],
    ["4-letter currency", { products: [{ id: "p", variants: [{ id: "v", price: { amount: 1, currency: "USDD" } }] }] }],
    ["price without currency", { products: [{ id: "p", variants: [{ id: "v", price: { amount: 1 } }] }] }],
    ["legacy item_id shape", { products: [{ item_id: "p", price: "19.99 USD" }] }],
  ])("rejects %s", (_label, args) => {
    expect(ok("patch_product_feed_products", { feed_id: "f", ...args })).toBe(false);
  });
});

describe("include enums", () => {
  it.each([
    ["list_ads", {}, "serving_issues"],
    ["get_ad", { ad_id: "ad_1" }, "serving_issues"],
    ["list_ad_groups", {}, "serving_issues"],
    ["get_ad_group", { ad_group_id: "ag_1" }, "serving_issues"],
    ["list_product_feeds", {}, "product_count"],
  ])("%s accepts %s only", (name, args, value) => {
    expect(ok(name as string, { ...(args as object), include: [value] })).toBe(true);
    expect(ok(name as string, { ...(args as object), include: ["bogus"] })).toBe(false);
  });
});

describe("required-by-spec fields", () => {
  it("create_ad needs name and status", () => {
    const ad = { ad_group_id: "ag_1", name: "My ad", status: "paused", creative: { type: "product_ad_template", title: "Hello", body: "b" } };
    expect(ok("create_ad", ad)).toBe(true);
    expect(ok("create_ad", { ...ad, name: undefined })).toBe(false);
    expect(ok("create_ad", { ...ad, status: undefined })).toBe(false);
  });

  it("create_ad_group needs status; product_set may be null", () => {
    const ag = { campaign_id: "c", name: "Group", status: "active", bidding_config: { billing_event_type: "click" } };
    expect(ok("create_ad_group", ag)).toBe(true);
    expect(ok("create_ad_group", { ...ag, product_set: null })).toBe(true);
    expect(ok("create_ad_group", { ...ag, status: undefined })).toBe(false);
  });

  it("create_product_feed needs a name of at most 255 chars", () => {
    expect(ok("create_product_feed", {})).toBe(false);
    expect(ok("create_product_feed", { name: "x".repeat(255) })).toBe(true);
    expect(ok("create_product_feed", { name: "x".repeat(256) })).toBe(false);
  });
});

describe("fields outside the spec are no longer sent", () => {
  it("list_ads drops campaign_id; create_ad / merge drop description", async () => {
    expect(Object.keys(tools.list_ads.shape)).not.toContain("campaign_id");
    expect(Object.keys(tools.list_product_feeds.shape)).not.toContain("order");
    expect(Object.keys(tools.create_ad.shape)).not.toContain("description");
    expect(Object.keys(tools.update_ad.shape)).not.toContain("description");
    expect(Object.keys(tools.merge_custom_audiences.shape)).not.toContain("description");
    expect(Object.keys(tools.create_product_feed.shape)).not.toContain("url");
  });
});

describe("create_lead_sync_subscription", () => {
  const secret = `whsec_${"A".repeat(42)}A=`;
  const base = { ad_account_id: "adacct_1", idempotency_key: "k1", destination_url: "https://hooks.example.com/leads" };

  it("accepts a Standard Webhooks secret and https URL", () => {
    expect(ok("create_lead_sync_subscription", { ...base, signing_secret: secret })).toBe(true);
    expect(ok("create_lead_sync_subscription", base)).toBe(true);
  });

  it.each([
    ["short secret", { signing_secret: "s3cr3t" }],
    ["secret without whsec_ prefix", { signing_secret: `abcde_${"A".repeat(42)}A=` }],
    ["secret with bad final base64 char", { signing_secret: `whsec_${"A".repeat(42)}B=` }],
    ["http URL", { destination_url: "http://hooks.example.com/leads" }],
    ["URL over 2048 chars", { destination_url: `https://e.com/${"a".repeat(2040)}` }],
  ])("rejects %s", (_l, args) => {
    expect(ok("create_lead_sync_subscription", { ...base, ...args })).toBe(false);
  });

  it("list requires a non-empty ad_account_id", () => {
    expect(ok("list_lead_sync_subscriptions", { ad_account_id: "" })).toBe(false);
    expect(ok("list_lead_sync_subscriptions", { ad_account_id: "x".repeat(257) })).toBe(false);
  });
});

describe("create_partner_data_upload", () => {
  const base = { data_type: "identity_graph", snapshot_date: "2026-12-01", file_name: "graph_2026-12-01.parquet", file_size_bytes: 1, sha256: "a".repeat(64) };

  it("accepts the spec shape, including the 100 GiB size limit", () => {
    expect(ok("create_partner_data_upload", base)).toBe(true);
    expect(ok("create_partner_data_upload", { ...base, file_size_bytes: 107374182400 })).toBe(true);
  });

  it.each([
    ["uppercase sha256", { sha256: "A".repeat(64) }],
    ["non-parquet file", { file_name: "graph.csv" }],
    ["file name starting with a dot", { file_name: ".graph.parquet" }],
    ["file name over 200 chars", { file_name: `${"a".repeat(193)}.parquet` }],
    ["size over 100 GiB", { file_size_bytes: 107374182401 }],
    ["size 0", { file_size_bytes: 0 }],
  ])("rejects %s", (_l, args) => {
    expect(ok("create_partner_data_upload", { ...base, ...args })).toBe(false);
  });
});

describe("pagination limits match the spec", () => {
  it.each([
    ["list_audience_operations", { custom_audience_id: "ca_1" }, 100],
    ["query_product_feed_products", { feed_id: "f" }, 500],
    ["get_ad_eligibility_job_results", { batch_id: "b" }, 100],
  ])("%s allows limit up to %s", (name, args, max) => {
    expect(ok(name as string, { ...(args as object), limit: max })).toBe(true);
    expect(ok(name as string, { ...(args as object), limit: (max as number) + 1 })).toBe(false);
    expect(ok(name as string, { ...(args as object), limit: 0 })).toBe(false);
  });

  it("eligibility results offset is 0–1000", () => {
    expect(ok("get_ad_eligibility_job_results", { batch_id: "b", offset: 0 })).toBe(true);
    expect(ok("get_ad_eligibility_job_results", { batch_id: "b", offset: 1000 })).toBe(true);
    expect(ok("get_ad_eligibility_job_results", { batch_id: "b", offset: 1001 })).toBe(false);
  });
});

describe("campaign times", () => {
  const base = { name: "Spring", status: "paused", budget: {} };
  it.each([
    [946684800, true],
    [4102444800, true],
    [946684799, false],
    [4102444801, false],
  ])("start_time %s → %s", (v, expected) => {
    expect(ok("create_campaign", { ...base, start_time: v })).toBe(expected);
    expect(ok("update_campaign", { campaign_id: "c", start_time: v })).toBe(expected);
  });
  it("update accepts null to clear times", () => {
    expect(ok("update_campaign", { campaign_id: "c", start_time: null, end_time: null })).toBe(true);
  });
});

describe("conversion event settings follow the spec", () => {
  const base = { name: "Purchases", event_type: "custom", attribution_window_days: 30 };
  it("accepts several sources and any non-empty custom event name", () => {
    expect(ok("create_conversion_event_setting", { ...base, source_ids: ["s1", "s2"], custom_event_name: "Lead Submitted" })).toBe(true);
  });
  it("rejects empty sources and an empty custom event name", () => {
    expect(ok("create_conversion_event_setting", { ...base, source_ids: [] })).toBe(false);
    expect(ok("create_conversion_event_setting", { ...base, source_ids: ["s1"], custom_event_name: "" })).toBe(false);
  });
});

describe("sandbox eligibility job bounds", () => {
  const base = {
    ad_account_id_body: "adacct_1",
    campaign_id: "c",
    association_id: "a",
    enrollment_generation: 1,
    consent_revision: 1,
    evaluation_context: { country_code: "US", locale: "en-US", region_code: "US-CA" },
    queries: [{ query_id: "q1", prompt: "best running shoes" }],
  };
  it("accepts a minimal valid job", () => expect(ok("create_ad_eligibility_job", base)).toBe(true));
  it.each([
    ["enrollment_generation 0", { enrollment_generation: 0 }],
    ["consent_revision 0", { consent_revision: 0 }],
    ["empty prompt", { queries: [{ query_id: "q1", prompt: "" }] }],
    ["query_id over 128", { queries: [{ query_id: "q".repeat(129), prompt: "p" }] }],
    ["1001 queries", { queries: Array.from({ length: 1001 }, (_, i) => ({ query_id: `q${i}`, prompt: "p" })) }],
    ["country_code over 8", { evaluation_context: { country_code: "x".repeat(9), locale: "en", region_code: "r" } }],
  ])("rejects %s", (_l, args) => {
    expect(ok("create_ad_eligibility_job", { ...base, ...args })).toBe(false);
  });
});

describe("other spec limits", () => {
  it("landing page template is capped at 2048 chars", () => {
    const lp = (n: number) => ({ landing_page_configuration: { query_string_template: "a".repeat(n) } });
    const ad = { ad_group_id: "ag", name: "My ad", status: "paused", creative: { type: "product_ad_template", title: "Hello", body: "b" } };
    expect(ok("create_ad", { ...ad, ...lp(2048) })).toBe(true);
    expect(ok("create_ad", { ...ad, ...lp(2049) })).toBe(false);
  });
  it("ad group context_hints are capped at 2000", () => {
    const ag = { campaign_id: "c", name: "Group", status: "active", bidding_config: { billing_event_type: "click" } };
    expect(ok("create_ad_group", { ...ag, context_hints: Array(2000).fill("h") })).toBe(true);
    expect(ok("create_ad_group", { ...ag, context_hints: Array(2001).fill("h") })).toBe(false);
  });
  it("list name filters reject whitespace-only names", () => {
    for (const t of ["list_campaigns", "list_ad_groups", "list_ads"]) {
      expect(ok(t, { name: "   " })).toBe(false);
      expect(ok(t, { name: "abc" })).toBe(true);
    }
  });
  it("daily spend limit window_id must be non-empty but may be null", () => {
    const base = { amount_micros: 1, expected_revision: 0 };
    expect(ok("set_ad_account_daily_spend_limit", { ...base, window_id: null })).toBe(true);
    expect(ok("set_ad_account_daily_spend_limit", { ...base, window_id: "" })).toBe(false);
    expect(ok("delete_ad_account_daily_spend_limit", { expected_revision: 0, window_id: "" })).toBe(false);
  });
  it("creation session caps return_uri and state", () => {
    expect(ok("create_ad_account_creation_session", { return_uri: "https://p.example.com/cb", state: "s".repeat(512) })).toBe(true);
    expect(ok("create_ad_account_creation_session", { return_uri: "https://p.example.com/cb", state: "s".repeat(513) })).toBe(false);
  });
  it("replace_audience_members file metadata bounds", () => {
    const base = { custom_audience_id: "ca", idempotency_key: "k", expected_revision: 0, file_id: "f" };
    expect(ok("replace_audience_members", { ...base, file_size: 500000000, filename: "a.csv" })).toBe(true);
    expect(ok("replace_audience_members", { ...base, file_size: 500000001 })).toBe(false);
    expect(ok("replace_audience_members", { ...base, filename: "" })).toBe(false);
  });
});

describe("typed update payloads", () => {
  const creative = { type: "chat_card", title: "Hi", body: "b", file_id: "file_1" };

  it("update_ad accepts a 1-char title (create needs 3)", () => {
    expect(ok("update_ad", { ad_id: "a", creative: { ...creative, title: "H" } })).toBe(true);
    expect(ok("create_ad", { ad_group_id: "ag", name: "My ad", status: "paused", creative: { ...creative, title: "H" } })).toBe(false);
  });

  it("update_ad rejects a creative missing required fields or with a bad crop", () => {
    expect(ok("update_ad", { ad_id: "a", creative: { title: "Hi", body: "b" } })).toBe(false);
    expect(ok("update_ad", { ad_id: "a", creative: { ...creative, title: "   " } })).toBe(false);
    expect(ok("update_ad", { ad_id: "a", creative: { ...creative, image_crop: { x: 0, y: 0, width: 1 } } })).toBe(false);
    expect(ok("update_ad", { ad_id: "a", creative: { ...creative, image_crop: { x: 0, y: 0, width: 1, height: 1 } } })).toBe(true);
  });

  it("update_ad_group validates bidding_config and allows clearing product_set", () => {
    expect(ok("update_ad_group", { ad_group_id: "g", bidding_config: { billing_event_type: "click", strategy: "target_cpa", target_micros: 1 } })).toBe(true);
    expect(ok("update_ad_group", { ad_group_id: "g", bidding_config: { strategy: "target_cpa" } })).toBe(false);
    expect(ok("update_ad_group", { ad_group_id: "g", product_set: null })).toBe(true);
    expect(ok("update_ad_group", { ad_group_id: "g", landing_page_configuration: null })).toBe(true);
  });

  it("update_campaign validates targeting", () => {
    expect(ok("update_campaign", { campaign_id: "c", targeting: { platforms: { included: ["ios_app"] } } })).toBe(true);
    expect(ok("update_campaign", { campaign_id: "c", targeting: { platforms: { included: ["smart_tv"] } } })).toBe(false);
    expect(ok("update_campaign", { campaign_id: "c", targeting: { locations: { include: [{ name: "no id" }] } } })).toBe(false);
  });

  it("create_campaign_hierarchy reuses the atomic schemas", () => {
    const args = {
      campaign: { name: "Spring", status: "paused", budget: { lifetime_spend_limit_micros: 1_000_000 } },
      ad_group: { name: "Group", status: "paused", bidding_config: { billing_event_type: "click" } },
      ad: { name: "My ad", status: "paused", creative: { type: "product_ad_template", title: "Hello", body: "b" } },
    };
    expect(ok("create_campaign_hierarchy", args)).toBe(true);
    expect(ok("create_campaign_hierarchy", { ...args, ad: { ...args.ad, creative: { ...args.ad.creative, body: "x".repeat(101) } } })).toBe(false);
    expect(ok("create_campaign_hierarchy", { ...args, campaign: { ...args.campaign, status: undefined } })).toBe(false);
  });
});
