import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  Sandbox, SandboxNotFoundError, SandboxNotRunningError, SandboxUnreachableError
} from 'e2b';
import { z } from 'zod';
import type { SharedSandboxInfo } from '@manus-next/shared';
import type { AppConfig } from '../config.js';
import { bootstrap } from './bootstrap.js';
import { PublicError, ROOT, publicError, savePrivate } from './common.js';
import { Mirror } from './mirror.js';

const stateSchema = z.object({
  sandboxId: z.string().min(1),
  trafficAccessToken: z.string().min(1),
  restoring: z.boolean().optional()
});

export class Computer {
  private readonly listeners = new Set<(info: SharedSandboxInfo) => void>();
  private readonly stateFile: string;
  private info: SharedSandboxInfo;
  private box?: Sandbox;
  private pending?: Promise<SharedSandboxInfo>;
  private restarting = false;
  private backupError: string | null = null;
  private stopped = false;
  private started = 0;
  private renewed = 0;
  private timer?: NodeJS.Timeout;
  private syncing?: Promise<void>;
  readonly mirror: Mirror;

  constructor(private readonly config: AppConfig) {
    this.mirror = new Mirror(config.dataDir);
    this.stateFile = path.join(config.dataDir, 'sandbox-state.json');
    this.info = {
      status: 'uninitialized', sandboxId: null,
      templateId: config.e2bTemplateId, templateName: config.e2bTemplateName,
      workspaceRoot: ROOT, desktopReady: false, terminalReady: false, browserCdpReady: false,
      desktopEmbedUrl: '/api/computer/desktop/desktop.html',
      terminalEmbedUrl: '/api/computer/terminal/'
    };
    if (existsSync(this.stateFile)) void this.ensure().catch(() => {});
  }

  getInfo(): SharedSandboxInfo {
    return {
      ...this.info,
      uptimeSeconds: this.started ? Math.floor((Date.now() - this.started) / 1000) : 0
    };
  }

  subscribe(listener: (info: SharedSandboxInfo) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(changes: Partial<SharedSandboxInfo>) {
    Object.assign(this.info, changes);
    for (const listener of this.listeners) {
      try { listener(this.getInfo()); } catch { /* A disconnected SSE subscriber cannot fail startup. */ }
    }
  }

  private async open(restart: boolean) {
    const { e2bApiKey: apiKey, e2bTemplateId, sandboxTimeoutMs: timeoutMs } = this.config;
    if (!apiKey) throw new PublicError(503, 'Computer credentials are not configured');
    let state;
    try {
      state = stateSchema.parse(JSON.parse(await readFile(this.stateFile, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.update({
      status: state ? 'reconnecting' : 'booting', sandboxId: state?.sandboxId ?? null,
      desktopReady: false, terminalReady: false, browserCdpReady: false, error: null
    });
    let box: Sandbox | undefined;
    if (state) {
      try {
        box = await Sandbox.connect(state.sandboxId, { apiKey, timeoutMs });
      } catch (error) {
        // A transient control-plane/network failure must never fork the computer.
        if (!(error instanceof SandboxNotFoundError)) throw error;
      }
    }
    const created = !box;
    const restoring = created || !!state?.restoring;
    box ??= await Sandbox.create(e2bTemplateId, {
      apiKey, timeoutMs, network: { allowPublicTraffic: false }, secure: true
    });
    const current = { sandboxId: box.sandboxId, trafficAccessToken: box.trafficAccessToken };
    // Persist before bootstrap so a retry reuses this instance after partial startup.
    try {
      if (!box.trafficAccessToken) throw new PublicError(503, 'Private computer access unavailable');
      await savePrivate(this.stateFile, JSON.stringify({ ...current, restoring }));
    } catch (error) {
      // If disk persistence fails, do not accumulate unreachable computers on retries.
      if (created) await box.kill().catch(() => {});
      throw error;
    }
    this.renewed = Date.now();
    await bootstrap(box, restart);
    if (restoring) {
      await this.mirror.restore(box);
      await savePrivate(this.stateFile, JSON.stringify(current));
    }
    if (this.info.sandboxId !== box.sandboxId || !this.started) this.started = this.renewed;
    this.box = box;
  }

  private async ready(restart: boolean) {
    const { sandboxTimeoutMs } = this.config;
    try {
      const box = this.box;
      if (box && !restart && await box.isRunning({ requestTimeoutMs: 8_000 }).catch(() => false)) {
        if (Date.now() - this.renewed >= sandboxTimeoutMs / 2) {
          await box.setTimeout(sandboxTimeoutMs);
          this.renewed = Date.now();
        }
      } else {
        await this.open(restart);
      }
      this.update({
        status: 'ready', sandboxId: this.box!.sandboxId, error: this.backupError,
        desktopReady: true, terminalReady: true, browserCdpReady: true,
        expiresAt: new Date(this.renewed + sandboxTimeoutMs).toISOString()
      });
      return this.getInfo();
    } catch (error) {
      this.box = undefined;
      const safe = publicError(error);
      this.update({
        status: 'error', error: safe.message, desktopReady: false,
        terminalReady: false, browserCdpReady: false, expiresAt: null
      });
      throw safe;
    }
  }

  ensure(restart = false): Promise<SharedSandboxInfo> {
    if (this.stopped) return Promise.reject(new PublicError(503, 'Computer service stopped'));
    if (this.pending) {
      // An explicit restart arriving during a health check still has to run.
      if (restart && !this.restarting) return this.pending.then(() => this.ensure(true));
      return this.pending;
    }
    this.restarting = restart;
    // Defer until pending is installed, even for reentrant status listeners.
    this.pending = Promise.resolve().then(() => this.ready(restart)).finally(() => {
      this.pending = undefined;
      this.schedule();
    });
    return this.pending;
  }

  private schedule() {
    if (this.stopped || this.timer || !this.config.e2bApiKey) return;
    const interval = Math.min(this.box ? 30_000 : 5_000, this.config.sandboxTimeoutMs / 3);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.ensure().then(() => {
        if (this.box && !this.syncing && !this.stopped) {
          this.syncing = this.snapshot(this.box).finally(() => { this.syncing = undefined; });
        }
      }).catch(() => {});
    }, interval);
    this.timer.unref();
  }

  async snapshot(box: Sandbox) {
    let failure = null;
    try {
      await this.mirror.sync(box);
    } catch {
      failure = 'Workspace backup incomplete. Retrying on next sync.';
    }
    if (box === this.box && this.backupError !== failure) {
      this.backupError = failure;
      this.update({ error: failure });
    }
  }

  async use<T>(action: (box: Sandbox) => Promise<T>): Promise<T> {
    if (!this.box || this.pending || this.stopped) await this.ensure();
    const box = this.box!;
    this.info.lastActiveAt = new Date().toISOString();
    try {
      return await action(box);
    } catch (error) {
      if (this.box === box && (error instanceof SandboxNotFoundError ||
          error instanceof SandboxNotRunningError || error instanceof SandboxUnreachableError)) {
        this.box = undefined;
        // Reconnect for the next caller. Never replay possibly completed shell/input actions.
        await this.ensure().catch(() => {});
      }
      throw publicError(error);
    }
  }

  async shutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pending?.catch(() => {});
    await this.syncing;
    if (this.box) await this.snapshot(this.box);
    this.listeners.clear();
    // Leave the private instance alive for reconnect until its E2B timeout.
  }
}
