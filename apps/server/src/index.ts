import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { loadConfig } from './config.js';
import { createOrchestratorService } from './orchestrator/index.js';
import { createSandboxService } from './sandbox/index.js';

export async function startServer(config = loadConfig()) {
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '16mb' }));

  const sandbox = createSandboxService(config);
  const orchestrator = createOrchestratorService({ config, sandbox });

  sandbox.onStatusChange((info) => {
    orchestrator.broadcastEvent({ type: 'sandbox.status', sandbox: info });
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      version: '0.1.0',
      sandbox: sandbox.getInfo(),
      models: {
        parent: config.parentModel,
        child: config.childModel,
        childPro: config.childProModel
      }
    });
  });

  sandbox.registerRoutes(app);
  orchestrator.registerRoutes(app);

  if (fs.existsSync(config.webDistDir)) {
    app.use(express.static(config.webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(config.webDistDir, 'index.html'));
    });
  }

  const server = http.createServer(app);

  server.on('upgrade', (req, socket, head) => {
    const handled = sandbox.handleUpgrade(req, socket, head);
    if (!handled) {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => {
      console.log(`[manus-next] listening on http://${config.host}:${config.port}`);
      resolve();
    });
  });

  const onSignal = () => void shutdown().finally(() => process.exit(0));
  const shutdown = async () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await orchestrator.shutdown().catch(() => {});
    await sandbox.shutdown().catch(() => {});
    server.close();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  return { app, server, config, sandbox, orchestrator, shutdown };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((err) => {
    console.error('[manus-next] fatal startup error:', err);
    process.exit(1);
  });
}
