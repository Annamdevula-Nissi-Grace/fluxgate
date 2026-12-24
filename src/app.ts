import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfiguredGeminiKey, maskApiKey, saveEnvKey } from './envLoader.ts';
import { FluxGateEngine, GatewayHttpError } from './gatewayEngine.ts';
import { OpsPulseService } from './opspulse/incidentService.ts';
import { verifyGeminiApiKey } from './providers/upstreamRouter.ts';
import type { IncidentStatus } from './types.ts';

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
    const MAX_BYTES = 512 * 1024;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BYTES) {
        reject(new Error('Request payload exceeds 512KB limit'));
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
  const opsPulse = new OpsPulseService(engine);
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
          service: 'FluxGate Resilience Gateway + OpsPulse Enterprise Triage',
          liveGemini: engine.isLiveGeminiConfigured(),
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
            incidents: opsPulse.listIncidents(40),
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

      // 4. Live Gemini API Key Configuration (persisted locally in gitignored .env)
      if (pathname === '/api/gemini-key' && method === 'GET') {
        const key = getConfiguredGeminiKey();
        sendJson(res, 200, {
          live: Boolean(key),
          maskedKey: maskApiKey(key),
        });
        return;
      }

      if (pathname === '/api/gemini-key' && method === 'POST') {
        const body = await readJsonBody<{ apiKey?: string; verify?: boolean }>(req);
        const rawKey = (body.apiKey ?? '').trim();
        if (!rawKey) {
          sendJson(res, 400, { error: 'MISSING_KEY', message: 'Please provide a valid Gemini API key.' });
          return;
        }

        if (body.verify !== false) {
          const check = await verifyGeminiApiKey(rawKey);
          if (!check.valid) {
            sendJson(res, 400, {
              error: 'INVALID_GEMINI_KEY',
              message: check.error ?? 'Could not validate Gemini API key with Google servers.',
            });
            return;
          }
        }

        saveEnvKey('GEMINI_API_KEY', rawKey);
        // Clear simulated cache entries so subsequent requests hit real Gemini 2.5 immediately
        engine.cache.clear();
        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);

        sendJson(res, 200, {
          live: true,
          maskedKey: maskApiKey(rawKey),
          state: snapshot,
        });
        return;
      }

      // 5. Primary Data-Plane Gateway Endpoint
      if (method === 'POST' && pathname === '/v1/gateway/complete') {
        const body = await readJsonBody<{
          tenantId?: string;
          prompt?: string;
          systemInstruction?: string;
          responseMimeType?: 'text/plain' | 'application/json';
          model?: string;
          bypassCache?: boolean;
        }>(req);

        const headerTenant = req.headers['x-tenant-id'];
        const tenantId =
          body.tenantId ?? (typeof headerTenant === 'string' ? headerTenant : 'acme-prod');

        const result = await engine.processRequest({
          tenantId,
          prompt: String(body.prompt ?? ''),
          systemInstruction: body.systemInstruction,
          responseMimeType: body.responseMimeType,
          model: body.model,
          bypassCache: Boolean(body.bypassCache),
        });

        sendJson(res, 200, result, {
          'X-Request-Id': result.requestId,
          'X-FluxGate-Cache': result.cache.type,
          'X-FluxGate-Provider': result.provider,
          'X-FluxGate-Live': String(result.liveMode),
          'X-FluxGate-Failover': String(result.failoverUsed),
          'X-FluxGate-Latency-Ms': String(result.latencyMs),
          'X-RateLimit-Limit': String(result.rateLimit.limit),
          'X-RateLimit-Remaining': String(result.rateLimit.remaining),
          'X-RateLimit-Reset-Ms': String(result.rateLimit.resetMs),
        });
        return;
      }

      // 6. Drop-in OpenAI SDK Compatible Endpoint (/v1/chat/completions)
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
        const systemParts = messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content ?? '')
          .filter(Boolean);
        const userParts = messages
          .filter((m) => m.role !== 'system')
          .map((m) => m.content ?? '')
          .filter(Boolean);

        const result = await engine.processRequest({
          tenantId,
          prompt: userParts.join('\n').trim(),
          systemInstruction: systemParts.length > 0 ? systemParts.join('\n') : undefined,
          model: body.model ?? 'gemini-2.5-flash',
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
              liveMode: result.liveMode,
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

      // ==================================================================
      // 7. OpsPulse Enterprise Incident Triage Platform Endpoints
      // ==================================================================
      if (pathname === '/api/opspulse/incidents' && method === 'GET') {
        sendJson(res, 200, {
          incidents: opsPulse.listIncidents(50),
          state: engine.getControlPlaneSnapshot(),
        });
        return;
      }

      if (pathname === '/api/opspulse/incidents' && method === 'POST') {
        const body = await readJsonBody<{
          title?: string;
          service?: string;
          departmentTenant?: string;
          reporter?: string;
          rawSignal?: string;
          bypassCache?: boolean;
        }>(req);

        const incident = await opsPulse.createAndTriageIncident({
          title: body.title,
          service: String(body.service ?? 'payments-api'),
          departmentTenant: body.departmentTenant,
          reporter: body.reporter,
          rawSignal: String(body.rawSignal ?? ''),
          bypassCache: Boolean(body.bypassCache),
        });

        broadcastSse('incident', incident);
        sendJson(res, 201, {
          incident,
          state: engine.getControlPlaneSnapshot(),
        });
        return;
      }

      if (pathname.startsWith('/api/opspulse/incidents/') && method === 'PATCH') {
        const parts = pathname.split('/').filter(Boolean);
        // ['api', 'opspulse', 'incidents', ':id', 'status']
        if (parts.length === 5 && parts[4] === 'status') {
          const id = decodeURIComponent(parts[3]);
          const body = await readJsonBody<{ status?: IncidentStatus }>(req);
          const updated = opsPulse.updateIncidentStatus(id, body.status as IncidentStatus);
          broadcastSse('incident_updated', updated);
          sendJson(res, 200, { incident: updated });
          return;
        }
      }

      if (pathname.startsWith('/api/opspulse/incidents/') && method === 'POST') {
        const parts = pathname.split('/').filter(Boolean);
        // ['api', 'opspulse', 'incidents', ':id', 'postmortem']
        if (parts.length === 5 && parts[4] === 'postmortem') {
          const id = decodeURIComponent(parts[3]);
          const body = await readJsonBody<{ tenantId?: string }>(req);
          const report = await opsPulse.generatePostmortem(id, body.tenantId ?? 'sre-oncall');
          sendJson(res, 200, {
            ...report,
            state: engine.getControlPlaneSnapshot(),
          });
          return;
        }
      }

      // 8. Control Plane Mutation Routes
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
          geminiModel?: string;
        }>(req);

        const updated = engine.providers.updateProvider(providerId, patch);
        const snapshot = engine.getControlPlaneSnapshot();
        broadcastSse('state', snapshot);
        sendJson(res, 200, { provider: updated, state: snapshot });
        return;
      }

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

      if (pathname === '/api/circuits/reset' && method === 'POST') {
        engine.resetCircuits();
        sendJson(res, 200, { reset: true, state: engine.getControlPlaneSnapshot() });
        return;
      }

      if (pathname === '/api/reset' && method === 'POST') {
        opsPulse.clearIncidents();
        engine.resetAllState();
        broadcastSse('incidents_cleared', {});
        sendJson(res, 200, { reset: true, state: engine.getControlPlaneSnapshot() });
        return;
      }

      // 9. Static Web UI Routes (/app -> OpsPulse Enterprise App, / -> FluxGate Control Plane)
      if (method === 'GET') {
        let relativePath = pathname.replace(/^\/+/, '');
        if (pathname === '/' || pathname === '/control') {
          relativePath = 'index.html';
        } else if (pathname === '/app' || pathname === '/opspulse') {
          relativePath = 'opspulse.html';
        }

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
