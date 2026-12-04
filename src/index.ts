#!/usr/bin/env node
import { createRequire } from 'node:module';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_API_BASE, LnkibApiClient } from './client.js';
import { createLnkibHttpServer } from './http.js';
import { createLnkibMcpServer } from './server.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

function parseCliOptions(argv: string[]) {
  const isHttp =
    argv.includes('--http') ||
    process.env.LNKIB_MCP_TRANSPORT?.trim().toLowerCase() === 'http';

  const portFlagIndex = argv.indexOf('--port');
  const portRaw =
    (portFlagIndex >= 0 ? argv[portFlagIndex + 1] : undefined) ??
    process.env.LNKIB_MCP_PORT ??
    '3333';
  const port = Number.parseInt(portRaw, 10);

  const hostFlagIndex = argv.indexOf('--host');
  const host =
    (hostFlagIndex >= 0 ? argv[hostFlagIndex + 1] : undefined) ??
    process.env.LNKIB_MCP_HOST?.trim() ??
    '127.0.0.1';

  return { isHttp, host, port: Number.isFinite(port) && port >= 0 ? port : 3333 };
}

async function main(): Promise<void> {
  const { isHttp, host, port } = parseCliOptions(process.argv.slice(2));
  const baseUrl = process.env.LNKIB_API_BASE?.trim() || DEFAULT_API_BASE;
  const apiKey = process.env.LNKIB_API_KEY?.trim();

  if (isHttp) {
    const httpServer = createLnkibHttpServer({
      defaultApiKey: apiKey,
      apiBaseUrl: baseUrl,
      version,
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        console.error(`@lnkib/mcp v${version} listening on http://${host}:${port}/mcp (health: /health)`);
        resolve();
      });
    });
    return;
  }

  if (!apiKey) {
    console.error('Error: LNKIB_API_KEY environment variable is required.');
    process.exit(1);
  }

  const client = new LnkibApiClient(apiKey, baseUrl, fetch, version);
  const server = createLnkibMcpServer(client, version);
  const transport = new StdioServerTransport();

  await server.connect(transport);
}

main().catch((err) => {
  console.error('lnkib MCP server failed:', err);
  process.exit(1);
});
