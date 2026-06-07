#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createCodeIntelMcpServer } from './mcp-server.js';

async function main() {
  const server = createCodeIntelMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('petask-code-intel MCP server running on stdio');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
