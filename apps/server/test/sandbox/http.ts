import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import type { SandboxService } from '../../src/contracts.js';

export async function listen(service: SandboxService) {
  const app = express();
  app.use(express.json({ limit: '16mb' }));
  service.registerRoutes(app);
  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    if (!service.handleUpgrade(req, socket, head)) socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP server failed to bind');
  const base = 'http://127.0.0.1:' + address.port;
  return {
    base,
    async close() {
      await service.shutdown();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
}
