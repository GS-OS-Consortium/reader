import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createManualTools, TOOL_DESCRIPTIONS } from './tools.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, mcp-session-id, MCP-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'mcp-session-id',
};

export function createMcpHandler(options = {}) {
  const tools = options.tools ?? createManualTools(options);

  return async function handleMcp(req, res) {
    for (const [key, value] of Object.entries(CORS)) {
      res.setHeader(key, value);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE, OPTIONS' });
      res.end();
      return;
    }

    let parsedBody;
    if (req.method === 'POST') {
      try {
        parsedBody = await readJsonBody(req);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error' },
          id: null,
        }));
        return;
      }
    }

    const server = createMcpServer(tools);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  };
}

function createMcpServer(tools) {
  const server = new McpServer({
    name: 'appleii-reader',
    version: '1.0.0',
  });

  server.registerTool('search', {
    description: TOOL_DESCRIPTIONS.search,
    inputSchema: {
      query: z.string().describe('Search text. Prefer printed call names when known.'),
      collections: z.array(z.string()).optional().describe('Book slugs to include, e.g. IIgs_Toolbox_1'),
      limit: z.number().int().positive().optional(),
      diagnostics: z.boolean().optional().describe('Return separate keyword_rank, vector_rank, bm25, vector_distance, keyword_hits, and vector_hits.'),
    },
  }, async (args) => textResult(() => tools.search(args)));

  server.registerTool('read_pages', {
    description: TOOL_DESCRIPTIONS.read_pages,
    inputSchema: {
      book: z.string().describe('Book slug, e.g. IIgs_Toolbox_1'),
      pages: z.union([
        z.number().int().positive(),
        z.array(z.number().int().positive()),
      ]).describe('PDF page number or list of page numbers'),
    },
  }, async (args) => textResult(() => tools.read_pages(args)));

  server.registerTool('read_routine', {
    description: TOOL_DESCRIPTIONS.read_routine,
    inputSchema: {
      routine: z.string().describe('Routine name (e.g. NewControl, DragRect) or call number (e.g. $0910)'),
      book: z.string().optional().describe('Optional book slug, e.g. IIgs_Toolbox_1'),
      include_figures: z.boolean().optional().describe('Attach associated figure images (default true)'),
    },
  }, async (args) => {
    try {
      const { images, ...payload } = await tools.read_routine(args);
      const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
      for (const image of images ?? []) {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      }
      return { content };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      };
    }
  });

  server.registerTool('page_image', {
    description: TOOL_DESCRIPTIONS.page_image,
    inputSchema: {
      book: z.string().describe('Book slug, e.g. IIgs_Toolbox_1'),
      page: z.number().int().positive().describe('PDF page number'),
    },
  }, async (args) => {
    try {
      const image = await tools.page_image(args);
      return {
        content: [
          { type: 'image', data: image.data, mimeType: image.mimeType },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      };
    }
  });

  return server;
}

async function textResult(run) {
  try {
    const result = await run();
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  if (!raw.length) return undefined;
  return JSON.parse(raw.toString('utf8'));
}
