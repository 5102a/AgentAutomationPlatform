import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { safeTraceUrl } from './browser-task-recovery.mjs';

export function createIsolatedStagehandBrowser(launch, { cwd, env, startUrl, signal, readOnly = false, progress, guard, trace }) {
  const client = new Client({ name: 'aap-stagehand-task', version: '1.0.0' });
  const transport = new StdioClientTransport({ ...launch, cwd, env, stderr: 'ignore' });
  const server = new McpServer({ name: 'isolated-stagehand', version: '1.0.0' }, {
    capabilities: { tools: {} },
  });
  const timings = [];
  const visited = new Set();
  let connection;
  let cleanup;

  const connect = () => connection ??= client.connect(transport, { signal });
  const call = async params => {
    signal.throwIfAborted();
    await connect();
    const started = performance.now();
    if (readOnly) await trace?.record('tool_started', { tool: params.name, url: safeTraceUrl(params.arguments?.url) });
    try {
      const result = await client.callTool(params, undefined, { signal, timeout: 300_000 });
      if (readOnly && !result.isError && (params.name === 'run' || params.name === 'snapshot')) {
        const { url, httpStatus, retryAfter } = JSON.parse(result.content[0].text);
        if (typeof url === 'string') visited.add(url);
        await trace?.record('page_read', { tool: params.name, url: safeTraceUrl(url), httpStatus });
        if (!retryAfter && [502, 503, 504].includes(httpStatus)) progress?.('transient-http');
      }
      return result;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      if (readOnly) await trace?.record('tool_finished', { tool: params.name, durationMs }).catch(() => {});
      timings.push({ tool: params.name, totalMs: durationMs });
    }
  };
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    await connect();
    const list = await client.listTools(undefined, { signal });
    return { ...list, tools: list.tools.filter(tool => !['aap_close_browser', 'aap_web_review'].includes(tool.name)) };
  });
  server.server.setRequestHandler(CallToolRequestSchema, request => {
    if (['aap_close_browser', 'aap_web_review'].includes(request.params.name)) throw new Error('This browser command is internal.');
    const { name, arguments: input = {} } = request.params;
    return guard ? guard.callTool(name, input, () => call(request.params), signal) : call(request.params);
  });

  return {
    server,
    async review(input) {
      const result = await call({ name: 'aap_web_review', arguments: input });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    async bootstrap() {
      const open = () => call({ name: 'run', arguments: { url: startUrl } });
      const response = await (guard ? guard.callTool('run', { url: startUrl }, open, signal) : open());
      const message = response.content[0]?.text;
      if (response.isError) throw new Error(message || 'Could not open the browser start page.');
      const { url, snapshot } = JSON.parse(message);
      return { url, formattedTree: snapshot };
    },
    visited: () => visited,
    timings: () => ({
      tools: [...timings],
      toolsTotalMs: timings.reduce((sum, item) => sum + item.totalMs, 0),
    }),
    finish() {
      return cleanup ??= (async () => {
        if (!connection) return { status: 'not-opened' };
        const receipt = await connection.then(() => client.callTool({
          name: 'aap_close_browser', arguments: {},
        }, undefined, { timeout: 12_000 })).catch(() => undefined);
        await transport.close().catch(() => {});
        if (!receipt || receipt.isError) return { status: 'unverified' };
        if (receipt.structuredContent) return receipt.structuredContent.status === 'closed'
          ? receipt.structuredContent : { status: 'unverified' };
        // Read-only and older workers use the original text receipt.
        return { status: receipt.content?.[0]?.text === 'Browser closed.' ? 'closed' : 'unverified' };
      })();
    },
  };
}
