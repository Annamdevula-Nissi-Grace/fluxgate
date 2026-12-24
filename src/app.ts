import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FluxGateEngine, GatewayHttpError } from './gatewayEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 256 * 1024;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BYTES) {
        reject(new Error('Request payload exceeds 256KB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
        resolve(parsed);
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });

    req.on('error', reject);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tenant-Id',
    ...extraHeaders,
  });
  res.end(body);
}

export function createGatewayServer(engine: FluxGateEngine): http.Server {
  const sseClients = new Set<ServerResponse>();
  const startedAtMs = Date.now();

  const broadcastSse = (eventName: string, data: unknown) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(frame);
      }
    }
  };

  engine.on('telemetry', (payload) => broadcastSse('telemetry', payload));
  engine.on('reset', (state) => broadcastSse('state', state));

  // Periodic state pulse so circuit cooldown timers & token buckets refresh smoothly
  const pulseTimer = setInterval(() => {
    if (sseClients.size > 0) {
      broadcastSse('state', engine.getControlPlaneSnapshot());
    }
  }, 2000);
  pulseTimer.unref();

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tenant-Id',
      });
      res.end();
      return;
    }

    try {
      // 1. Health Endpoint
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'FluxGate Resilience & FinOps Gateway',
          uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // 2. Live SSE Stream
      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        res.write(
          `event: init\ndata: ${JSON.stringify({
            state: engine.getControlPlaneSnapshot(),
            logs: engine.store.getRecentLogs(40),
          })}\n\n`
        );
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // 3. Full Control Plane Snapshot
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, {
          state: engine.getControlPlaneSnapshot(),
          logs: engine.store.getRecentLogs(40),
        });
        return;
      }

      // 4. Primary Data-Plane Gateway Endpoint
      if (method === 'POST' && pathname === '/v1/gateway/complete') {
        const body = await readJsonBody<{
          tenantId?: string;
          prompt?: string;
          model?: string;
          bypassCache?: boolean;
        }>(req);

        const headerTenant = req.headers['x-tenant-id'];
        const tenantId =
          body.tenantId ?? (typeof headerTenant === 'string' ? headerTenant : 'acme-prod');

        const result = await engine.processRequest({
          tenantId,
          prompt: String(body.prompt ?? ''),
          model: body.model,
          bypassCache: Boolean(body.bypassCache),
        });

        sendJson(res, 200, result, {
          'X-Request-Id': result.requestId,
          'X-FluxGate-Cache': result.cache.type,
          'X-FluxGate-Provider': result.provider,
          'X-FluxGate-Failover': String(result.failoverUsed),
          'X-FluxGate-Latency-Ms': String(result.latencyMs),
          'X-RateLimit-Limit': String(result.rateLimit.limit),
          'X-RateLimit-Remaining': String(result.rateLimit.remaining),
          'X-RateLimit-Reset-Ms': String(result.rateLimit.resetMs),
        });
        return;
      }

      // 5. Drop-in OpenAI SDK Compatible Endpoint (/v1/chat/completions)
      if (method === 'POST' && pathname === '/v1/chat/completions') {
        const body = await readJsonBody<{
          model?: string;
          messages?: Array<{ role?: string; content?: string }>;
          user?: string;
        }>(req);

        const headerTenant = req.headers['x-tenant-id'];
        const tenantId =
          (typeof headerTenant === 'string' ? headerTenant : undefined) ??
          body.user ??
          'acme-prod';

        const messages = Array.isArray(body.messages) ? body.messages : [];
        const combinedPrompt = messages
          .map((m) => m.content ?? '')
          .filter(Boolean)
          .join('\n')
          .trim();

        const result = await engine.processRequest({
          tenantId,
          prompt: combinedPrompt,
          model: body.model ?? 'gpt-4o',
        });

        sendJson(
          res,
          200,
          {
            id: result.requestId,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: result.model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: result.output,
                },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: Math.round(result.tokensUsed * 0.35),
              completion_tokens: Math.round(result.tokensUsed * 0.65),
              total_tokens: result.tokensUsed,
            },
            fluxgate: {
              provider: result.provider,
              cache: result.cache,
              failoverUsed: result.failoverUsed,
              costUsd: result.costUsd,
              savedUsd: result.savedUsd,
              latencyMs: result.latencyMs,
            },
          },
          {
            'X-FluxGate-Cache': result.cache.type,
            'X-FluxGate-Provider': result.provider,
          }
        );
        return;
      }

      // 6. Update Provider Chaos / Upstream Settings
      if (method === 'PATCH' && pathname.startsWith('/api/providers/')) {
        const providerId = decodeURIComponent(pathname.replace('/api/providers/', ''));
        const patch = await readJsonBody<{
          baseLatencyMs?: number;
          jitterMs?: number;
          failureRate?: number;
          forcedOutage?: boolean;
          costPer1kTokensUsd?: number;
          upstreamUrl?: string;
          apiKey?: string;
        }>(req);

        const updated = engine.providers.updateProvider(providerId, patch);
        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);
        sendJson(res, 200, { provider: updated, state: snapshot });
        return;
      }

      // 7. Upsert Tenant Rate-Limit & FinOps Policy
      if (method === 'PUT' && pathname.startsWith('/api/tenants/')) {
        const tenantId = decodeURIComponent(pathname.replace('/api/tenants/', ''));
        const body = await readJsonBody<{
          name?: string;
          requestsPerMinute?: number;
          burstCapacity?: number;
          dailyBudgetUsd?: number;
        }>(req);

        const existing = engine.store.getTenant(tenantId);
        engine.store.upsertTenant({
          tenantId,
          name: body.name ?? existing.name,
          requestsPerMinute: Number(body.requestsPerMinute ?? existing.requestsPerMinute),
          burstCapacity: Number(body.burstCapacity ?? existing.burstCapacity),
          dailyBudgetUsd: Number(body.dailyBudgetUsd ?? existing.dailyBudgetUsd),
        });
        engine.rateLimiter.resetTenant(tenantId);

        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);
        sendJson(res, 200, { state: snapshot });
        return;
      }

      // 8. Update or Flush Semantic Cache
      if (pathname === '/api/cache/config' && method === 'PATCH') {
        const body = await readJsonBody<{
          similarityThreshold?: number;
          ttlMs?: number;
          maxEntries?: number;
        }>(req);
        engine.cache.updateConfig(body);
        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);
        sendJson(res, 200, { cache: engine.cache.getConfig(), state: snapshot });
        return;
      }

      if (pathname === '/api/cache' && method === 'DELETE') {
        engine.cache.clear();
        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);
        sendJson(res, 200, { cleared: true, state: snapshot });
        return;
      }

      // 9. Reset Circuit Breakers or Entire Sandbox State
      if (pathname === '/api/circuits/reset' && method === 'POST') {
        engine.resetCircuits();
        sendJson(res, 200, { reset: true, state: engine.getControlPlaneSnapshot() });
        return;
      }

      if (pathname === '/api/reset' && method === 'POST') {
        engine.resetAllState();
        sendJson(res, 200, { reset: true, state: engine.getControlPlaneSnapshot() });
        return;
      }

      // 10. Static Control-Plane Web UI
      if (method === 'GET') {
        const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(PUBLIC_DIR, relativePath));

        if (safePath.startsWith(PUBLIC_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const ext = path.extname(safePath).toLowerCase();
          const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'no-cache',
          });
          fs.createReadStream(safePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `Route ${method} ${pathname} not found` });
    } catch (err) {
      if (err instanceof GatewayHttpError) {
        sendJson(
          res,
          err.statusCode,
          {
            error: err.code,
            message: err.message,
            requestId: err.telemetry.requestId,
            outcome: err.telemetry.outcome,
            latencyMs: err.telemetry.latencyMs,
          },
          err.headers
        );
        return;
      }

      const message = err instanceof Error ? err.message : 'Unexpected server error';
      sendJson(res, 400, { error: 'BAD_REQUEST', message });
    }
  });

  server.on('close', () => {
    clearInterval(pulseTimer);
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
  });

  return server;
}
