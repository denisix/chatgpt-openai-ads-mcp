// Every operation, query param, header and request-body field in the published
// OpenAPI spec (test/fixtures/openapi.json) must be reachable through a tool, with
// matching enums, nullability and required-ness, and no fields the spec lacks.
// Refresh the fixture from https://developers.openai.com/ads/openapi.json and rerun.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import type { ZodTypeAny } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../src/tools/index.js";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec: Json = JSON.parse(fs.readFileSync(new URL("./fixtures/openapi.json", import.meta.url), "utf8"));

// Documented outside the spec (bulk: limited preview) or undocumented legacy endpoints.
const NOT_IN_SPEC = /^\/(bulk_mutation_jobs|lead_forms|business_agents|business_agent_tools|ad_account\/negative_keywords)(\/|$)/;
// Tools excluded from the sweep (none: create_campaign_hierarchy reuses the atomic schemas).
const SKIP_TOOLS = new Set<string>();
// Tools that nest each request's payload under an arg: request path -> arg name.
const NESTED: Record<string, Record<string, string>> = {
  create_campaign_hierarchy: { "/campaigns": "campaign", "/ad_groups": "ad_group", "/ads": "ad" },
};
/** View a tool's schema info from inside one nested arg. */
function scoped(info: Info, arg?: string): Info {
  if (!arg) return info;
  const pre = `${arg}.`;
  const strip = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).filter(([k]) => k.startsWith(pre)).map(([k, v]) => [k.slice(pre.length), v]));
  const strips = (s: Iterable<string>) => [...s].filter((k) => k.startsWith(pre)).map((k) => k.slice(pre.length));
  return { opaque: strips(info.opaque), enums: strip(info.enums), nulls: new Set(strips(info.nulls)), opts: new Set(strips(info.opts)), bounds: strip(info.bounds) };
}
// Mutually exclusive args: run one call per variant, each dropping one side.
const VARIANTS: Record<string, string[][]> = {
  update_ad_account_brand: [["name"], ["legal_name", "account_name", "brand_name"]],
  upload_image: [["image_url"], ["image_base64"]],
  list_audit_logs: [["before"], ["after"]],
};
// Known, intentional differences: "<tool> <kind>:<field>".
const ALLOWED = new Set([
  "upload_image body:file", // JSON variant sends image_url; file goes multipart
  "upload_image body:image_url", // multipart variant sends file; image_url goes JSON
  "upload_audience_file enum-untyped:purpose", // hardcoded to custom_audience
  "create_ad_eligibility_job enum-untyped:schema_version", // hardcoded to 1.0
  "create_ad_eligibility_job optional-but-required:ad_account_id", // body value comes from required ad_account_id_body
  "create_lead_sync_subscription optional-but-required:ad_account_id", // falls back to OPENAI_AD_ACCOUNT_ID, throws if unset
  "create_api_key bound-min:key_name=none (spec 1)", // arg `name` (min 1) is sent as key_name
  "create_lead_sync_subscription bound-min:ad_account_id=none (spec 1)", // blank arg falls back to env, then throws
]);

type Bounds = { min?: number; max?: number; pattern?: boolean };
type Info = { opaque: string[]; enums: Record<string, string[]>; nulls: Set<string>; opts: Set<string>; bounds: Record<string, Bounds> };
type Call = { tool: string; method: string; path: string; query: string[]; headers: string[]; body: string[]; multipart: boolean };

const norm = (p: string) => p.replace(/\[\]/g, "");
function sample(s: ZodTypeAny, p: string, info: Info): unknown {
  const d = s._def as Json;
  const t: string = d.typeName;
  if (t === "ZodOptional") info.opts.add(norm(p));
  if (t === "ZodNullable") info.nulls.add(norm(p));
  if (t === "ZodOptional" || t === "ZodNullable" || t === "ZodDefault") return sample(d.innerType, p, info);
  if (t === "ZodEffects") return sample(d.schema, p, info);
  if (t === "ZodString") {
    const c = Object.fromEntries((d.checks || []).map((x: Json) => [x.kind, x]));
    const date = c.regex && String(c.regex.regex).includes("\\d{4}-");
    info.bounds[norm(p)] = date
      ? { min: 10, max: 10, pattern: true } // YYYY-MM-DD regex fixes the length
      : { min: c.length?.value ?? c.min?.value ?? (c.url ? 1 : undefined), max: c.length?.value ?? c.max?.value, pattern: !!c.regex };
    if (c.url || /url$/.test(p)) return "https://example.com/x";
    if (c.regex && String(c.regex.regex).includes("\\d{4}")) return "2030-01-02";
    if (c.regex && String(c.regex.regex).includes("a-z0-9_-")) return "evt";
    if (p.endsWith("base64")) return Buffer.from("a@b.com\n").toString("base64");
    if (p.endsWith("filename")) return "f.csv";
    return "x".repeat(c.length?.value ?? Math.max(c.min?.value ?? 1, 5));
  }
  if (t === "ZodNumber") {
    const c = Object.fromEntries((d.checks || []).map((x: Json) => [x.kind, x]));
    info.bounds[norm(p)] = { min: c.min?.value, max: c.max?.value };
  }
  if (t === "ZodNumber") return Math.max((d.checks || []).find((x: Json) => x.kind === "min")?.value ?? 1, 1);
  if (t === "ZodBoolean") return true;
  if (t === "ZodEnum") return (info.enums[norm(p)] = d.values.map(String)), d.values[0];
  if (t === "ZodLiteral") return (info.enums[norm(p)] ??= [String(d.value)]), d.value;
  if (t === "ZodUnion") {
    if (d.options.every((o: Json) => o._def.typeName === "ZodLiteral")) info.enums[norm(p)] = d.options.map((o: Json) => String(o._def.value));
    return sample(d.options[0], p, info);
  }
  if (t === "ZodArray") {
    info.bounds[`${norm(p)}#items`] = { min: d.exactLength?.value ?? d.minLength?.value, max: d.exactLength?.value ?? d.maxLength?.value };
    const n = Math.max(d.minLength?.value ?? 1, d.exactLength?.value ?? 1);
    return Array.from({ length: n }, (_, i) => {
      const v = sample(d.type, `${p}[]`, info);
      return d.type._def.typeName === "ZodString" ? `${v}${i}` : v;
    });
  }
  if (t === "ZodObject") return Object.fromEntries(Object.entries(d.shape() as Record<string, ZodTypeAny>).map(([k, v]) => [k, sample(v, p ? `${p}.${k}` : k, info)]));
  if (t === "ZodRecord" || t === "ZodUnknown" || t === "ZodAny") return info.opaque.push(norm(p)), {};
  throw new Error(`unhandled ${t} at ${p}`);
}

function flat(o: unknown, p: string): string[] {
  if (Array.isArray(o)) return o.length && typeof o[0] === "object" ? flat(o[0], p) : [];
  if (o && typeof o === "object") return Object.entries(o).flatMap(([k, v]) => [p + k, ...flat(v, `${p}${k}.`)]);
  return [];
}

const R = (s: Json): Json => {
  while (s && s.$ref) s = s.$ref.slice(2).split("/").reduce((o: Json, k: string) => o[k], spec);
  return s;
};
function enumOf(v: Json): string[] | null {
  v = R(v);
  if (!v) return null;
  if (v.enum) return v.enum.map(String);
  if (v.items) return enumOf(v.items);
  for (const x of [...(v.anyOf || []), ...(v.oneOf || [])]) {
    const e = enumOf(x);
    if (e) return e;
  }
  return null;
}
/** Spec bounds of a schema: value/length under `f`, array size under `f#items`. */
function boundsOf(v: Json, f: string): Record<string, Bounds> {
  v = R(v);
  const out: Record<string, Bounds> = {};
  if (!v) return out;
  for (const x of [...(v.anyOf || []), ...(v.oneOf || [])]) if (R(x)?.type !== "null") Object.assign(out, boundsOf(x, f));
  const b = { min: v.minimum ?? v.minLength, max: v.maximum ?? v.maxLength, pattern: !!v.pattern };
  if (b.min !== undefined || b.max !== undefined || b.pattern) out[f] = b;
  if (v.minItems !== undefined || v.maxItems !== undefined) out[`${f}#items`] = { min: v.minItems, max: v.maxItems };
  if (v.items) {
    const ib = boundsOf(v.items, f);
    if (ib[f]) out[f] = ib[f];
  }
  return out;
}
type SpecBody = { fields: Set<string>; enums: Record<string, string[]>; nulls: Set<string>; req: Set<string>; bounds: Record<string, Bounds> };
function walk(s: Json, p: string, out: SpecBody, depth = 0): SpecBody {
  s = R(s);
  if (!s || depth > 6) return out;
  for (const x of [...(s.allOf || []), ...(s.anyOf || []), ...(s.oneOf || [])]) walk(x, p, out, depth);
  if (s.items) walk(s.items, p, out, depth + 1);
  const req = new Set<string>(s.required || []);
  for (const [k, v] of Object.entries<Json>(s.properties || {})) {
    const f = p + k;
    out.fields.add(f);
    if (req.has(k)) out.req.add(f);
    const e = enumOf(v);
    if (e) out.enums[f] = e;
    if ((R(v).anyOf || []).some((x: Json) => R(x).type === "null")) out.nulls.add(f);
    Object.assign(out.bounds, boundsOf(v, f));
    walk(v, `${f}.`, out, depth + 1);
  }
  return out;
}

const calls: Call[] = [];
const infos: Record<string, Info> = {};
const errors: string[] = [];

beforeAll(async () => {
  vi.stubEnv("OPENAI_ADS_API_KEY", "sk-test-12345678");
  vi.stubEnv("OPENAI_AD_ACCOUNT_ID", "adacct_1");
  let cur = "";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const multipart = init.body instanceof FormData;
    calls.push({
      tool: cur,
      method: init.method!,
      path: u.pathname.replace(/^\/v1/, ""),
      query: [...new Set([...u.searchParams.keys()].map((k) => k.replace(/\[\]$/, "")))],
      headers: Object.keys(init.headers as Record<string, string>).map((h) => h.toLowerCase()),
      body: multipart ? [...(init.body as FormData).keys()] : init.body ? flat(JSON.parse(init.body as string), "") : [],
      multipart,
    });
    return new Response(JSON.stringify({ id: "id_1", status: "succeeded" }), { status: 200 });
  });
  const tools: Record<string, { shape: Record<string, ZodTypeAny>; cb: (a: unknown) => Promise<unknown> }> = {};
  const server = new McpServer({ name: "t", version: "0" });
  (server as unknown as { tool: (...a: unknown[]) => void }).tool = (...a: unknown[]) => {
    tools[a[0] as string] = { shape: a[2] as never, cb: a[a.length - 1] as never };
  };
  registerAllTools(server);
  for (const [name, { shape, cb }] of Object.entries(tools)) {
    if (SKIP_TOOLS.has(name)) continue;
    const info: Info = { opaque: [], enums: {}, nulls: new Set(), opts: new Set(), bounds: {} };
    const args: Record<string, unknown> = Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, sample(v, k, info)]));
    if (name === "create_product_feed_sftp_access") args.authentication_method = "ssh_key";
    infos[name] = info;
    cur = name;
    for (const drop of VARIANTS[name] ?? [[]]) {
      const a = { ...args };
      for (const k of drop) delete a[k];
      await cb(a).catch((e: Error) => errors.push(`${name}: ${e.message}`));
    }
  }
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function gapsFor(path: string, method: string, op: Json): string[] {
  const re = new RegExp(`^${path.replace(/\{[^}]+\}/g, "[^/]+")}$`);
  const literal = (p: string) => Object.keys(spec.paths).some((q) => q !== path && q === p && spec.paths[q][method]);
  const hits = calls.filter((c) => c.method === method.toUpperCase() && re.test(c.path) && !literal(c.path));
  if (!hits.length) return ["(no tool calls this operation)"];
  const gaps: string[] = [];
  const params = (op.parameters || []).map(R);
  const knownQ = new Set(params.filter((x: Json) => x.in === "query").map((x: Json) => x.name));
  for (const tool of new Set(hits.map((c) => c.tool))) {
    const mine = hits.filter((c) => c.tool === tool);
    const info = scoped(infos[tool], NESTED[tool]?.[path]);
    const push = (g: string) => !ALLOWED.has(`${tool} ${g}`) && gaps.push(`${tool} ${g}`);
    const covered = (f: string) => info.opaque.some((o) => f === o || f.startsWith(`${o}.`));
    const sentQ = new Set(mine.flatMap((c) => c.query));
    const sentH = new Set(mine.flatMap((c) => c.headers));
    for (const prm of params) {
      if (prm.in === "query" && !sentQ.has(prm.name)) push(`query:${prm.name}`);
      if (prm.in === "header" && !sentH.has(prm.name.toLowerCase())) push(`header:${prm.name}`);
      if (prm.in === "query") for (const [f, b] of Object.entries(boundsOf(prm.schema, prm.name))) cmpBounds(f, b);
      const e = prm.in === "query" ? enumOf(prm.schema) : null;
      if (e) cmpEnum(prm.name, e);
    }
    for (const q of sentQ) if (!knownQ.has(q)) push(`extra-query:${q}`);
    for (const [ct, c] of Object.entries<Json>(R(op.requestBody)?.content || {})) {
      const isMp = ct.startsWith("multipart");
      const sent = mine.filter((x) => x.multipart === isMp);
      if (!sent.length) continue;
      const sentB = new Set(sent.flatMap((x) => x.body));
      const sb = walk(c.schema, "", { fields: new Set(), enums: {}, nulls: new Set(), req: new Set(), bounds: {} });
      for (const [f, b] of Object.entries(sb.bounds)) if (sentB.has(f.split("#")[0])) cmpBounds(f, b);
      for (const f of sb.fields) if (!sentB.has(f) && !covered(f)) push(`body:${f}`);
      for (const o of info.opaque) if (sb.fields.has(o)) push(`untyped:${o}`);
      for (const f of sentB) if (!sb.fields.has(f) && !covered(f)) push(`extra-field:${f}`);
      for (const [f, e] of Object.entries(sb.enums)) if (sentB.has(f)) cmpEnum(f, e);
      for (const f of sb.nulls) if (sentB.has(f) && !info.nulls.has(f) && !covered(f)) push(`not-nullable:${f}`);
      // A required field nested in an optional parent is only required when the parent is sent.
      for (const f of sb.req) if (info.opts.has(f)) push(`optional-but-required:${f}`);
    }
    // Our schema must neither reject spec-valid values nor accept values the spec forbids.
    function cmpBounds(f: string, sb: Bounds) {
      if (covered(f.split("#")[0]) || info.enums[f]) return; // an enum already pins the values
      const zb = info.bounds[f] ?? {};
      if (sb.pattern && !zb.pattern) push(`pattern-missing:${f}`);
      if (sb.min !== undefined && zb.min !== sb.min) push(`bound-min:${f}=${zb.min ?? "none"} (spec ${sb.min})`);
      if (sb.max !== undefined && zb.max !== sb.max) push(`bound-max:${f}=${zb.max ?? "none"} (spec ${sb.max})`);
      if (sb.min === undefined && zb.min !== undefined && zb.min > 0 && !f.endsWith("#items")) push(`bound-min-extra:${f}=${zb.min}`);
      if (sb.max === undefined && zb.max !== undefined) push(`bound-max-extra:${f}=${zb.max}`);
    }
    function cmpEnum(f: string, se: string[]) {
      const ze = info.enums[f];
      if (!ze) return covered(f) || push(`enum-untyped:${f}`);
      for (const v of se) if (!ze.includes(v)) push(`enum-missing:${f}=${v}`);
      for (const v of ze) if (!se.includes(v)) push(`enum-extra:${f}=${v}`);
    }
  }
  return gaps;
}

describe("OpenAPI spec conformance", () => {
  it("every tool call succeeds with a fully populated payload", () => {
    expect(errors).toEqual([]);
  });

  const ops: [string, string, Json][] = [];
  for (const [path, item] of Object.entries<Json>(spec.paths))
    for (const [m, op] of Object.entries<Json>(item)) if (["get", "post", "patch", "put", "delete"].includes(m)) ops.push([m, path, op]);

  it.each(ops.map(([m, p, op]) => [`${m.toUpperCase()} ${p}`, m, p, op]))("%s", (_label, m, p, op) => {
    const gaps = gapsFor(p as string, m as string, op);
    expect(gaps, `\n${gaps.join("\n")}\n`).toEqual([]);
  });

  it("only documented exceptions call paths outside the spec", () => {
    const inSpec = (c: Call) =>
      Object.entries<Json>(spec.paths).some(([p, it]) => it[c.method.toLowerCase()] && new RegExp(`^${p.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(c.path));
    expect(calls.filter((c) => !inSpec(c) && !NOT_IN_SPEC.test(c.path)).map((c) => `${c.tool} ${c.method} ${c.path}`)).toEqual([]);
  });
});
