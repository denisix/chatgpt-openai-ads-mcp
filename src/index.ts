#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { registerAllTools } from "./tools/index.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const server = new McpServer(
  {
    name: "chatgpt-openai-ads-mcp",
    version,
  },
  {
    capabilities: {
      tools: {},
    },
    instructions: `ChatGPT Advertiser API MCP — manage campaigns, ad groups, ads, assets, audiences, conversions, and insights.
Auth: set OPENAI_ADS_API_KEY (alias CHATGPT_ADS_API_KEY) in your MCP env. Optional OPENAI_AD_ACCOUNT_ID for multi-account.
Docs: https://developers.openai.com/ads/api-overview — Use get_ad_account first to verify key, then chain create_campaign -> create_ad_group -> create_ad (or create_campaign_hierarchy). Check review_status via get_ad; fetch insights via get_*_insights.
Lists are paginated: pass last_id as after while has_more is true. include: ["serving_issues"] on list/get campaigns, ad groups and ads explains why something is not serving.
GETs and requests with an idempotency key are retried automatically on 429/5xx; create_* tools generate a key if you omit one. Set OPENAI_ADS_READ_ONLY=1 to expose only read tools.`,
  }
);

registerAllTools(server);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Log to stderr only — stdout is MCP protocol
  console.error("chatgpt-openai-ads-mcp running on stdio");
}

main().catch((err) => {
  console.error("Fatal error starting chatgpt-openai-ads-mcp:", err);
  process.exit(1);
});
