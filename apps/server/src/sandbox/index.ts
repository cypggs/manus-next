import type { SharedSandboxInfo } from '@manus-next/shared';
import type { AppConfig } from '../config.js';
import type { SandboxService } from '../contracts.js';

/**
 * Foundation stub for `src/sandbox/`.
 * Stage 1B (`manus-next-codex63-sandbox`) replaces this module with the full
 * Shared Persistent E2B Computer Manager, noVNC/ttyd WebSocket reverse proxy,
 * and Child Agent computer tool executors.
 */
export function createSandboxService(config: AppConfig): SandboxService {
  const info: SharedSandboxInfo = {
    status: 'uninitialized',
    sandboxId: null,
    templateId: config.e2bTemplateId,
    templateName: config.e2bTemplateName,
    workspaceRoot: '/home/user/workspace',
    desktopReady: false,
    terminalReady: false,
    browserCdpReady: false,
    desktopEmbedUrl: '/api/computer/desktop/desktop.html',
    terminalEmbedUrl: '/api/computer/terminal/'
  };

  return {
    getInfo: () => ({ ...info }),
    ensureReady: async () => ({ ...info }),
    restartServices: async () => ({ ...info }),
    execCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'Sandbox service stub not yet initialized' }),
    readFile: async () => ({ content: '', bytes: Buffer.alloc(0), sizeBytes: 0, mimeType: 'text/plain' }),
    writeFile: async (p) => ({ path: p, sizeBytes: 0 }),
    listFiles: async () => [],
    browserAction: async () => ({ ok: false, error: 'Sandbox browser stub' }),
    desktopAction: async () => ({ ok: false, error: 'Sandbox desktop stub' }),
    captureScreenshot: async () => ({ screenshotUrl: '', capturedAt: new Date().toISOString() }),
    onStatusChange: () => () => {},
    registerRoutes: (app) => {
      app.get('/api/sandbox/status', (_req, res) => res.json({ sandbox: info }));
    },
    handleUpgrade: () => false,
    shutdown: async () => {}
  };
}
