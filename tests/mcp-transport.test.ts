import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

test('MCP SDK can initialize and call tools with the portable Fetch transport', async () => {
  const client = new Client({ name: 'postset-transport-test', version: '1.0.0' });
  const url = new URL('http://localhost:3000/mcp');
  const transport = new StreamableHTTPClientTransport(url, {
    async fetch(input, init) {
      const mcp = new McpServer({ name: 'postset-fixture', version: '1.0.0' });
      const handler = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, sessionIdGenerator: undefined });
      mcp.registerTool('fixture_status', { description: 'Report the fixture status' }, () => ({
        content: [{ type: 'text', text: 'ready' }],
      }));
      await mcp.connect(handler);
      try {
        return await handler.handleRequest(new Request(input, init));
      } finally {
        await mcp.close();
      }
    },
  });
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['fixture_status']);
    assert.deepEqual((await client.callTool({ name: 'fixture_status' })).content, [{ type: 'text', text: 'ready' }]);
  } finally {
    await client.close();
  }
});
