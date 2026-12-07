#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, ShadwClient, resolveConfig } from "./index.js";

const config = resolveConfig();
if (!config.token) console.error("shadw-mcp: SHADW_API_KEY is not set; only shadw_platform_status will work.");
if (process.env.SHADW_ENABLE_WRITES !== "1") console.error("shadw-mcp: read-only. Set SHADW_ENABLE_WRITES=1 to add the tools that deploy, delete and change Shadw.");
await createServer(new ShadwClient(config)).connect(new StdioServerTransport());
