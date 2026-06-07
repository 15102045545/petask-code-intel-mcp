#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_MCP_URL = 'http://127.0.0.1:37371/mcp';

function mcpUrl() {
  const value = process.env.PETASK_CODE_INTEL_MCP_URL?.trim();
  return new URL(value || DEFAULT_MCP_URL);
}

async function closeRemote(client: Client, transport: StreamableHTTPClientTransport) {
  await transport.terminateSession().catch(() => undefined);
  await client.close().catch(() => undefined);
  await transport.close().catch(() => undefined);
}

async function withRemoteClient<T>(url: URL, callback: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'petask-code-intel-stdio-proxy', version: '1.0.0' });
  const httpTransport = new StreamableHTTPClientTransport(url);
  await client.connect(httpTransport);
  try {
    return await callback(client);
  } finally {
    await closeRemote(client, httpTransport);
  }
}

async function main() {
  const url = mcpUrl();
  const server = new Server(
    {
      name: 'petask-code-intel',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {
          listChanged: true,
        },
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => withRemoteClient(url, (client) => client.listTools()));
  server.setRequestHandler(CallToolRequestSchema, (request) => withRemoteClient(url, (client) => client.callTool(request.params)));

  const shutdown = () => {
    server.close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
  console.error(`petask-code-intel stdio proxy forwarding to ${url.toString()}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
