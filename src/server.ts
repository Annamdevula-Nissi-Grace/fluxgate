import { createGatewayServer } from './app.ts';
import { FluxGateEngine } from './gatewayEngine.ts';

const PORT = Number(process.env.PORT ?? 4000);
const HOST = process.env.HOST ?? '127.0.0.1';

const engine = new FluxGateEngine();
const server = createGatewayServer(engine);

server.listen(PORT, HOST, () => {
  console.log(`
====================================================================
  FluxGate — Resilient API & AI FinOps Gateway
====================================================================
  Control Plane UI : http://${HOST}:${PORT}
  Gateway Proxy    : POST http://${HOST}:${PORT}/v1/gateway/complete
  OpenAI Drop-in   : POST http://${HOST}:${PORT}/v1/chat/completions
  Live SSE Stream  : GET  http://${HOST}:${PORT}/api/stream
====================================================================
`);
});

const shutdown = () => {
  console.log('\nShutting down FluxGate...');
  server.close(() => {
    engine.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
