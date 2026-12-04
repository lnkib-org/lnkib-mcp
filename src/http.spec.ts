import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLnkibHttpServer, handleLnkibHttpRequest } from './http.js';

describe('Streamable HTTP MCP server', () => {
  it('serves /health, rejects unauthenticated /mcp with 401, and handles stateless JSON-RPC round-trips', async () => {
    const seenAuth: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      seenAuth.push(`${headers['X-API-Key']} ${String(input)}`);
      return new Response(JSON.stringify({ ok: true, data: [{ id: 'dl-1', shortCode: 'demo' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const options = {
      version: '0.3.0-test',
      apiBaseUrl: 'https://api.test',
      fetchImpl: mockFetch,
    };

    // 0. Node server factory initializes cleanly
    const nodeServer = createLnkibHttpServer(options);
    assert.ok(nodeServer);

    // 1. /health
    const healthRes = await handleLnkibHttpRequest(new Request('http://127.0.0.1/health'), options);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; name: string; version: string };
    assert.deepEqual(health, { ok: true, name: '@lnkib/mcp', version: '0.3.0-test' });

    // 2. Unauthenticated POST /mcp -> 401 + WWW-Authenticate
    const unauthRes = await handleLnkibHttpRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      options,
    );
    assert.equal(unauthRes.status, 401);
    assert.match(unauthRes.headers.get('www-authenticate') ?? '', /Bearer/i);

    // 3. GET /mcp -> 405
    const getRes = await handleLnkibHttpRequest(new Request('http://127.0.0.1/mcp'), options);
    assert.equal(getRes.status, 405);

    // 4. Payload size limit -> 413
    const tooLargeRes = await handleLnkibHttpRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer iflow_live_http_test',
        },
        body: 'x'.repeat(128),
      }),
      { ...options, maxBodyBytes: 32 },
    );
    assert.equal(tooLargeRes.status, 413);

    // 5. Authenticated tools/list via Bearer header
    const listRes = await handleLnkibHttpRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer iflow_live_http_test',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      options,
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listJson.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('list_deeplinks'));
    assert.ok(names.includes('convert_coupang_deeplink'));

    // 6. Authenticated tools/call via X-API-Key header
    const callRes = await handleLnkibHttpRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-API-Key': 'iflow_live_xkey',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_deeplinks', arguments: {} },
        }),
      }),
      options,
    );
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(callJson.result.content[0].text, /"shortCode": "demo"/);
    assert.deepEqual(seenAuth, ['iflow_live_xkey https://api.test/api/v1/deeplinks']);
  });
});
