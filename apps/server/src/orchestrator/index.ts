import type { OrchestratorDeps, OrchestratorService } from '../contracts.js';

/**
 * Foundation stub for `src/orchestrator/`.
 * Stage 1C (`manus-next-opus55-orchestrator`) replaces this module with the full
 * Invisible Parent/Child Dual-Model Actor Engine, mid-run user interruption steering,
 * Main Session + Side-Chats SQLite store, Personal Memory (FTS5), Goals, and Cron Automations.
 */
export function createOrchestratorService({ sandbox }: OrchestratorDeps): OrchestratorService {
  return {
    registerRoutes: (app) => {
      app.get('/api/sessions', (_req, res) => {
        res.json({
          sessions: [
            {
              id: 'main',
              kind: 'main',
              title: '主会话 · Personal Agent',
              pinned: true,
              runState: 'idle',
              workspaceSubdir: '/home/user/workspace',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          ]
        });
      });
      app.get('/api/events', (_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(
          `data: ${JSON.stringify({
            type: 'connected',
            timestamp: new Date().toISOString(),
            sandbox: sandbox.getInfo()
          })}\n\n`
        );
      });
    },
    broadcastEvent: () => {},
    shutdown: async () => {}
  };
}
