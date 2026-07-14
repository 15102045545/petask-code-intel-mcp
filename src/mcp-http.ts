#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import type { CodeIntelMcpServices } from './mcp-server.js';
import { createCodeIntelMcpServer, createCodeIntelMcpServices } from './mcp-server.js';
import { ARTIFACT_ROOT, TARGET_REPO_ROOT, TOOL_ROOT } from './projects.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 37371;
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const SCIP_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

interface SessionRecord {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  createdAt: Date;
  lastSeenAt: Date;
}

type McpHttpRequest = IncomingMessage & {
  body?: unknown;
};

type McpHttpResponse = ServerResponse & {
  headersSent: boolean;
  json: (body: unknown) => void;
  send: (body: unknown) => void;
  status: (statusCode: number) => McpHttpResponse;
};

interface ScipRefreshScheduler {
  stop: () => Promise<void>;
}

function stringEnv(name: string, fallback: string) {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function numberEnv(name: string, fallback: number) {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function booleanEnv(name: string, fallback: boolean) {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} must be a boolean value`);
}

function nowIso() {
  return new Date().toISOString();
}

function errorResponse(res: McpHttpResponse, statusCode: number, message: string) {
  if (res.headersSent) return;
  res.status(statusCode).json({
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message,
    },
    id: null,
  });
}

function startScipRefreshScheduler(services: CodeIntelMcpServices): ScipRefreshScheduler {
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  async function refreshOnce() {
    if (stopped || inFlight) return;
    inFlight = services.scipIndex
      .refresh({ trigger: 'scheduled', publish: true })
      .then((result) => {
        services.codeIntel.clearProjectCache();
        console.error(`petask-code-intel scheduled SCIP refresh published ${result.generationId} (${result.indexBytes} bytes)`);
      })
      .catch((error: unknown) => {
        console.error('petask-code-intel scheduled SCIP refresh failed', error);
      })
      .finally(() => {
        inFlight = null;
      });
    await inFlight;
  }

  const timer = setInterval(() => {
    refreshOnce().catch((error: unknown) => {
      console.error('petask-code-intel scheduled SCIP refresh loop failed', error);
    });
  }, SCIP_REFRESH_INTERVAL_MS);
  timer.unref();

  refreshOnce().catch((error: unknown) => {
    console.error('petask-code-intel initial SCIP refresh failed', error);
  });

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight?.catch(() => undefined);
    },
  };
}

async function closeSession(sessionId: string, session: SessionRecord) {
  try {
    await session.transport.close();
  } finally {
    await session.server.close();
  }
}

async function main() {
  const host = stringEnv('PETASK_CODE_INTEL_MCP_HOST', DEFAULT_HOST);
  const port = numberEnv('PETASK_CODE_INTEL_MCP_PORT', DEFAULT_PORT);
  const sessionIdleMs = numberEnv('PETASK_CODE_INTEL_MCP_SESSION_IDLE_MS', DEFAULT_SESSION_IDLE_MS);
  const scipRefreshEnabled = booleanEnv('PETASK_CODE_INTEL_SCIP_REFRESH_ENABLED', false);
  const services = createCodeIntelMcpServices();
  const scipRefreshScheduler = scipRefreshEnabled
    ? startScipRefreshScheduler(services)
    : {
      async stop() {
        return undefined;
      },
    };
  const sessions = new Map<string, SessionRecord>();
  const app = createMcpExpressApp({ host });

  async function removeSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    await closeSession(sessionId, session);
  }

  app.get('/health', async (_req: McpHttpRequest, res: McpHttpResponse) => {
    try {
      const facts = await services.scipQuery.workspaceFacts();
      const coverage = facts.coverage;
      const ok =
        facts.index.exists &&
        facts.scopeFresh &&
        !('indexReadError' in facts) &&
        coverage !== null &&
        coverage.missingFiles === 0 &&
        coverage.extraIndexedFiles === 0;
      res.status(ok ? 200 : 503).json({
      ok,
      service: 'petask-code-intel',
      transport: 'streamable-http',
      endpoint: '/mcp',
      toolRoot: TOOL_ROOT,
      targetRoot: TARGET_REPO_ROOT,
      artifactRoot: ARTIFACT_ROOT,
      sessions: sessions.size,
      sessionIdleMs,
      scipRefresh: {
        enabled: scipRefreshEnabled,
        intervalMs: SCIP_REFRESH_INTERVAL_MS,
      },
      index: {
        exists: facts.index.exists,
        scopeFresh: facts.scopeFresh,
        coveragePercent: coverage?.coveragePercent ?? null,
        missingFiles: coverage?.missingFiles ?? null,
        extraIndexedFiles: coverage?.extraIndexedFiles ?? null,
        error: 'indexReadError' in facts ? facts.indexReadError : null,
      },
      time: nowIso(),
      });
    } catch (error) {
      res.status(503).json({
        ok: false,
        service: 'petask-code-intel',
        transport: 'streamable-http',
        error: error instanceof Error ? error.message : String(error),
        time: nowIso(),
      });
    }
  });

  app.post('/mcp', async (req: McpHttpRequest, res: McpHttpResponse) => {
    try {
      const sessionId = Array.isArray(req.headers['mcp-session-id']) ? req.headers['mcp-session-id'][0] : req.headers['mcp-session-id'];
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          errorResponse(res, 404, 'Invalid MCP session ID');
          return;
        }

        session.lastSeenAt = new Date();
        await session.transport.handleRequest(req, res, req.body);
        return;
      }

      if (!isInitializeRequest(req.body)) {
        errorResponse(res, 400, 'MCP initialize request is required before session requests');
        return;
      }

      const server = createCodeIntelMcpServer(services);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (initializedSessionId) => {
          sessions.set(initializedSessionId, {
            server,
            transport,
            createdAt: new Date(),
            lastSeenAt: new Date(),
          });
        },
      });

      transport.onclose = () => {
        const initializedSessionId = transport.sessionId;
        if (initializedSessionId) sessions.delete(initializedSessionId);
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('petask-code-intel MCP HTTP request failed', error);
      errorResponse(res, 500, 'Internal MCP server error');
    }
  });

  app.get('/mcp', async (req: McpHttpRequest, res: McpHttpResponse) => {
    try {
      const sessionId = Array.isArray(req.headers['mcp-session-id']) ? req.headers['mcp-session-id'][0] : req.headers['mcp-session-id'];
      if (!sessionId) {
        res.status(400).send('Invalid or missing MCP session ID');
        return;
      }

      const session = sessions.get(sessionId);
      if (!session) {
        res.status(400).send('Invalid or missing MCP session ID');
        return;
      }

      session.lastSeenAt = new Date();
      await session.transport.handleRequest(req, res);
    } catch (error) {
      console.error('petask-code-intel MCP HTTP stream failed', error);
      if (!res.headersSent) res.status(500).send('Internal MCP server error');
    }
  });

  app.delete('/mcp', async (req: McpHttpRequest, res: McpHttpResponse) => {
    try {
      const sessionId = Array.isArray(req.headers['mcp-session-id']) ? req.headers['mcp-session-id'][0] : req.headers['mcp-session-id'];
      if (!sessionId) {
        res.status(400).send('Invalid or missing MCP session ID');
        return;
      }

      const session = sessions.get(sessionId);
      if (!session) {
        res.status(400).send('Invalid or missing MCP session ID');
        return;
      }

      session.lastSeenAt = new Date();
      await session.transport.handleRequest(req, res);
      await removeSession(sessionId);
    } catch (error) {
      console.error('petask-code-intel MCP session termination failed', error);
      if (!res.headersSent) res.status(500).send('Internal MCP server error');
    }
  });

  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - sessionIdleMs;
    for (const [sessionId, session] of sessions) {
      if (session.lastSeenAt.getTime() <= cutoff) {
        removeSession(sessionId).catch((error: unknown) => {
          console.error(`petask-code-intel failed to close idle MCP session ${sessionId}`, error);
        });
      }
    }
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  const httpServer = app.listen(port, host, () => {
    console.error(`petask-code-intel MCP server running at http://${host}:${port}/mcp`);
  });

  let shuttingDown = false;

  async function closeHttpServer() {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error & { code?: string }) => {
        if (!error || error.code === 'ERR_SERVER_NOT_RUNNING') {
          resolve();
          return;
        }
        reject(error);
      });
    });
  }

  async function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`petask-code-intel MCP HTTP server received ${signal}`);
    clearInterval(cleanupTimer);
    const closeHttpServerPromise = closeHttpServer();
    await scipRefreshScheduler.stop();

    await Promise.all(
      [...sessions.entries()].map(async ([sessionId, session]) => {
        sessions.delete(sessionId);
        await closeSession(sessionId, session);
      }),
    );
    await closeHttpServerPromise;
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT').finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM').finally(() => process.exit(0));
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
