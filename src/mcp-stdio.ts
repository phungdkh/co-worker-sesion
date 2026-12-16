import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const serverUrl = process.env.SERVER_URL ?? 'http://localhost:3000';
const accessToken = process.env.MCP_ACCESS_TOKEN ?? '';

async function main(): Promise<void> {
  const client = new Client({ name: 'shared-ai-sessions-stdio-proxy', version: '0.1.0' });
  const httpTransport = new StreamableHTTPClientTransport(new URL('/mcp', serverUrl), {
    requestInit: {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    },
  });

  await client.connect(httpTransport);

  const proxyServer = new Server(
    { name: 'shared-ai-sessions-stdio-proxy', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  proxyServer.setRequestHandler(ListToolsRequestSchema, async () => client.listTools());
  proxyServer.setRequestHandler(CallToolRequestSchema, async (req) =>
    client.callTool({ name: req.params.name, arguments: req.params.arguments })
  );
  proxyServer.setRequestHandler(ListResourcesRequestSchema, async () => client.listResources());
  proxyServer.setRequestHandler(ReadResourceRequestSchema, async (req) =>
    client.readResource({ uri: req.params.uri })
  );

  const stdioTransport = new StdioServerTransport();
  await proxyServer.connect(stdioTransport);
}

main().catch((err) => {
  console.error('Failed to start stdio MCP proxy:', err);
  process.exit(1);
});
