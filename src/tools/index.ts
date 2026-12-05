import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isReadOnly } from "../config.js";
import { registerAdAccountTools } from "./ad-account.js";
import { registerCampaignTools } from "./campaigns.js";
import { registerAdGroupTools } from "./ad-groups.js";
import { registerAdTools } from "./ads.js";
import { registerInsightTools } from "./insights.js";
import { registerFileTools } from "./files.js";
import { registerAudienceTools } from "./audiences.js";
import { registerBusinessAgentTools } from "./business-agents.js";
import { registerLeadFormTools } from "./lead-forms.js";
import { registerLeadSyncTools } from "./lead-sync.js";
import { registerConversionTools } from "./conversions.js";
import { registerProductFeedTools } from "./product-feeds.js";
import { registerGeoPartnerTools } from "./geo-partner.js";
import { registerWorkflowTools } from "./workflows.js";
import { registerAuditLogTools } from "./audit-logs.js";
import { registerSandboxTools } from "./sandbox.js";
import { registerBulkTools } from "./bulk.js";

// Naming convention decides the hints: reads never change state; these prefixes delete, stop or overwrite.
const READ = /^(get|list|search|query)_/;
const DESTRUCTIVE = /^(archive|delete|remove|replace|cancel)_/;

/** Register every tool with MCP hints; in read-only mode skip anything that writes. */
export function registerAllTools(mcp: McpServer): void {
  const readOnly = isReadOnly();
  const server = Object.create(mcp) as McpServer;
  // Every tool is registered as tool(name, description, shape, handler).
  server.tool = ((name: string, description: string, shape: never, cb: never) => {
    const read = READ.test(name);
    if (readOnly && !read) return undefined;
    return mcp.tool(name, description, shape, { readOnlyHint: read, destructiveHint: !read && DESTRUCTIVE.test(name), openWorldHint: true }, cb);
  }) as never;
  registerAdAccountTools(server);
  registerCampaignTools(server);
  registerAdGroupTools(server);
  registerAdTools(server);
  registerInsightTools(server);
  registerFileTools(server);
  registerAudienceTools(server);
  registerBusinessAgentTools(server);
  registerLeadFormTools(server);
  registerLeadSyncTools(server);
  registerConversionTools(server);
  registerProductFeedTools(server);
  registerGeoPartnerTools(server);
  registerWorkflowTools(server);
  registerAuditLogTools(server);
  registerSandboxTools(server);
  registerBulkTools(server);
}
