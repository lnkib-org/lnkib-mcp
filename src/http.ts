import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { DEFAULT_API_BASE, LnkibApiClient } from './client.js';
import { createLnkibMcpServer } from './server.js';

export interface LnkibHttpServerOptions {
  /** Fallback API key when the request does not send Authorization or X-API-Key. */
  defaultApiKey?: string;
  apiBaseUrl?: string;
  version?: string;
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function extractApiKey(headers: Headers, fallback?: string): string | null {
  const auth = headers.get('authorization');
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const headerKey = headers.get('x-api-key');
  if (headerKey?.trim()) {
    return headerKey.trim();
  }
  if (fallback?.trim()) return fallback.trim();
  return null;
}

function jsonResponse(status: number, payload: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}

/**
 * Web-standard Request/Response handler for the stateless Streamable HTTP MCP server.
 * Works directly in Node.js (via createLnkibHttpServer), Cloudflare Workers, Deno, and Bun.
 */
export async function handleLnkibHttpRequest(
  request: Request,
  options: LnkibHttpServerOptions = {},
): Promise<Response> {
  const apiBaseUrl = options.apiBaseUrl?.trim() || DEFAULT_API_BASE;
  const version = options.version ?? 'dev';
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const url = new URL(request.url, 'http://127.0.0.1');

  if (url.pathname === '/health') {
    if (request.method !== 'GET') {
      return jsonResponse(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET /health' } }, { Allow: 'GET' });
    }
    return jsonResponse(200, { ok: true, name: '@lnkib/mcp', version });
  }

  if (url.pathname !== '/mcp') {
    return jsonResponse(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  }

  if (request.method !== 'POST') {
    return jsonResponse(
      405,
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST /mcp (stateless Streamable HTTP).' },
        id: null,
      },
      { Allow: 'POST' },
    );
  }

  const apiKey = extractApiKey(request.headers, options.defaultApiKey);
  if (!apiKey) {
    return jsonResponse(
      401,
      {
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Missing API key. Send Authorization: Bearer <key> or X-API-Key header.' },
        id: null,
      },
      { 'WWW-Authenticate': 'Bearer realm="lnkib-mcp"' },
    );
  }

  const rawBytes = new Uint8Array(await request.arrayBuffer());
  if (rawBytes.byteLength > maxBodyBytes) {
    return jsonResponse(413, { jsonrpc: '2.0', error: { code: -32000, message: 'Payload too large' }, id: null });
  }

  let parsedBody: unknown;
  if (rawBytes.byteLength > 0) {
    try {
      parsedBody = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return jsonResponse(400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: invalid JSON' }, id: null });
    }
  }

  const client = new LnkibApiClient(apiKey, apiBaseUrl, fetchImpl, version);
  const server = createLnkibMcpServer(client, version);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request, { parsedBody });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Internal server error';
    return jsonResponse(500, { jsonrpc: '2.0', error: { code: -32603, message }, id: null });
  } finally {
    await transport.close();
    await server.close();
  }
}

class PayloadTooLargeError extends Error {}

async function readLimitedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError('Request body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function toWebHeaders(raw: IncomingMessage['headers']): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  return headers;
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  const body = Buffer.from(await response.arrayBuffer());
  res.end(body);
}

export function createLnkibHttpServer(options: LnkibHttpServerOptions = {}): Server {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const hasBody = method !== 'GET' && method !== 'HEAD';
      let body: Buffer | undefined;
      if (hasBody) {
        try {
          body = await readLimitedBody(req, maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            await writeWebResponse(
              res,
              jsonResponse(413, { jsonrpc: '2.0', error: { code: -32000, message: 'Payload too large' }, id: null }),
            );
            return;
          }
          throw err;
        }
      }

      const webReq = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method,
        headers: toWebHeaders(req.headers),
        body: body && body.byteLength > 0 ? new Uint8Array(body) : undefined,
      });

      const webRes = await handleLnkibHttpRequest(webReq, options);
      await writeWebResponse(res, webRes);
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Internal server error';
        await writeWebResponse(res, jsonResponse(500, { jsonrpc: '2.0', error: { code: -32603, message }, id: null }));
      }
    }
  });
}
