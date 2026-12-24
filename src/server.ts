import { createGatewayServer } from './app.ts';
import { getConfiguredGeminiKey, loadDotEnv, maskApiKey } from './envLoader.ts';
import { FluxGateEngine } from './gatewayEngine.ts';

loadDotEnv();

const PORT = Number(process.env.PORT ?? 4000);
const HOST = process.env.HOST ?? '127.0.0.1';

const engine = new FluxGateEngine();
const server = createGatewayServer(engine);

server.listen(PORT, HOST, () => {
  const key = getConfiguredGeminiKey();
  const modeLabel = key
    ? `LIVE GOOGLE GEMINI 2.5 (${maskApiKey(key)})`
    : 'SIMULATION (Paste GEMINI_API_KEY in Web UI or .env for Live Gemini)';

  console.log(`
==========================================================================
  FluxGate + OpsPulse Enterprise Platform
==========================================================================
  OpsPulse Enterprise App  : http://${HOST}:${PORT}/app
  FluxGate Control Plane   : http://${HOST}:${PORT}/
  Upstream AI Mode         : ${modeLabel}
  Gateway Proxy Endpoint   : POST http://${HOST}:${PORT}/v1/gateway/complete
  OpenAI Drop-in Endpoint  : POST http://${HOST}:${PORT}/v1/chat/completions
==========================================================================
`);
});

const shutdown = () => {
  console.log('\nShutting down FluxGate + OpsPulse...');
  server.close(() => {
    engine.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
