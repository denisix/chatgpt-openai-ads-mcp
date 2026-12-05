import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { adsRequest, requireIdempotencyKey } from "../lib/ads-client.js";
import { validateExternalUrl } from "../lib/ssrf-guard.js";
import { acct, idem, out } from "../lib/validators.js";
import { campaignCreateFields } from "./campaigns.js";
import { adGroupCreateFields } from "./ad-groups.js";
import { adCreateFields } from "./ads.js";

/** Pull an entity id out of varied API response shapes ({id}, {data:{id}}, {kind:{id}}). */
function extractId(res: Record<string, unknown>): string | undefined {
  if (typeof res.id === "string") return res.id;
  const data = res.data;
  if (data && typeof data === "object" && "id" in data && typeof data.id === "string") return data.id;
  for (const v of Object.values(res)) {
    if (v && typeof v === "object" && "id" in v && typeof v.id === "string") return v.id;
  }
  return undefined;
}

export function registerWorkflowTools(server: McpServer) {
  server.tool(
    "create_campaign_hierarchy",
    "Composite: create campaign → ad group → ad in one call; returns all three IDs. On partial failure earlier objects remain — clean up with update/archive. Prefer atomic create_* tools for fine-grained control.",
    {
      ad_account_id: acct,
      idempotency_key: idem.describe("Base key, suffixed -campaign/-adgroup/-ad; auto-generated if omitted."),
      campaign: z.object(campaignCreateFields).describe("Campaign payload (same as create_campaign)."),
      ad_group: z.object(adGroupCreateFields).describe("Ad group payload (same as create_ad_group; campaign_id auto-injected)."),
      ad: z.object(adCreateFields).describe("Ad payload (same as create_ad; ad_group_id auto-injected)."),
    },
    async ({ ad_account_id, idempotency_key, campaign, ad_group, ad }) => {
      const baseKey = requireIdempotencyKey(idempotency_key);
      if (ad.creative?.target_url) validateExternalUrl(ad.creative.target_url, { requireHttps: true, paramName: "ad.creative.target_url" });

      const step = async (path: string, body: Record<string, unknown>, suffix: string, label: string) => {
        const res = (await adsRequest({
          method: "POST",
          path,
          body,
          adAccountId: ad_account_id,
          idempotencyKey: `${baseKey}${suffix}`,
        })) as Record<string, unknown>;
        const id = extractId(res);
        if (!id) throw new Error(`${label} created but no ID found in response: ${JSON.stringify(res).slice(0, 800)}`);
        return { res, id };
      };

      // Keep created IDs on failure so the agent can clean up or retry with the same idempotency_key.
      const done: string[] = [];
      const run = async (path: string, body: Record<string, unknown>, suffix: string, label: string, cleanup: string) => {
        try {
          const r = await step(path, body, suffix, label);
          done.push(`${label.toLowerCase().replace(" ", "_")}_id ${r.id} (${cleanup})`);
          return r;
        } catch (e) {
          if (!done.length) throw e;
          throw new Error(`${(e as Error).message}\nAlready created: ${done.join(", ")}. Retry with idempotency_key "${baseKey}" to resume, or clean up.`);
        }
      };
      const camp = await run("/campaigns", campaign, "-campaign", "Campaign", "archive_campaign");
      const group = await run("/ad_groups", { ...ad_group, campaign_id: camp.id }, "-adgroup", "Ad group", "archive_ad_group");
      const created = await run("/ads", { ...ad, ad_group_id: group.id }, "-ad", "Ad", "archive_ad");

      return out({
        campaign: camp.res,
        ad_group: group.res,
        ad: created.res,
        ids: { campaign_id: camp.id, ad_group_id: group.id, ad_id: created.id },
        next_steps: [
          `Campaign ${camp.id} — get_campaign / activate_campaign.`,
          `Ad group ${group.id} — get_ad_group.`,
          `Ad ${created.id} — check review_status via get_ad, preview via create_ad_preview.`,
        ],
      });
    }
  );
}
