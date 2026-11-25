import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export function createIsolatedStagehandBrowser(launch, { cwd, env, startUrl, signal }) {
  const client = new Client({ name: 'aap-stagehand-task', version: '1.0.0' });
  const transport = new StdioClientTransport({ ...launch, cwd, env, stderr: 'ignore' });
  const server = new McpServer({ name: 'isolated-stagehand', version: '1.0.0' }, {
    capabilities: { tools: {} },
  });
  const timings = [];
  let connection;
  let cleanup;

  const connect = () => connection ??= client.connect(transport, { signal });
  const call = async params => {
    signal.throwIfAborted();
    await connect();
    const started = performance.now();
    try {
      return await client.callTool(params, undefined, { signal, timeout: 300_000 });
    } finally {
      timings.push({ tool: params.name, totalMs: Math.round(performance.now() - started) });
    }
  };
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    await connect();
    return client.listTools(undefined, { signal });
  });
  server.server.setRequestHandler(CallToolRequestSchema, request => call(request.params));

  return {
    server,
    async bootstrap() {
      const response = await call({ name: 'run', arguments: { url: startUrl } });
      const message = response.content[0]?.text;
      if (response.isError) throw new Error(message || 'Could not open the browser start page.');
      const { url, snapshot } = JSON.parse(message);
      return { url, formattedTree: snapshot };
    },
    timings: () => ({
      tools: [...timings],
      toolsTotalMs: timings.reduce((sum, item) => sum + item.totalMs, 0),
    }),
    finish() {
      return cleanup ??= transport.close().catch(() => {});
    },
  };
}
