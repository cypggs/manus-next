import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  GuestUnresponsiveError, Sandbox, SandboxNotFoundError, SandboxNotRunningError, SandboxUnreachableError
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
  paused: z.boolean().optional(),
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
  // Keep renewal attempts separate from the deadline. E2B may cap an
  // otherwise successful extension at the lifetime limit of the current run.
  private renewed = 0;
  private deadline = 0;
  private timer?: NodeJS.Timeout;
  private active = 0;
  private activity = 0;
  private syncing?: Promise<void>;
  private pausing?: Promise<void>;
  private renewing?: Promise<void>;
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
    // A saved id is dormant locally until the first explicit request. Even an
    // older saved instance may have auto-paused while this process was down.
    try {
      const state = this.readState();
      if (state) {
        Object.assign(this.info, { sandboxId: state.sandboxId, status: 'paused', expiresAt: null });
        // Shutdown mirrors the workspace, but a running guest can outlive the
        // server. Bound that orphaned lease without ever connecting on boot.
        if (!state.paused && config.e2bApiKey) {
          this.timer = setTimeout(() => {
            if (this.stopped || this.activity) return;
            this.pause(state, () => Sandbox.pause(state.sandboxId, { apiKey: config.e2bApiKey }));
          }, config.sandboxIdleTimeoutMs);
          this.timer.unref();
        }
      }
    } catch {
      this.update({ status: 'error', error: 'Cannot read computer state' });
    }
  }

  private readState() {
    try {
      return stateSchema.parse(JSON.parse(readFileSync(this.stateFile, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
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
    const state = this.readState();
    this.update({
      status: state ? 'reconnecting' : 'booting', sandboxId: state?.sandboxId ?? null,
      desktopReady: false, terminalReady: false, browserCdpReady: false, error: null
    });
    let box: Sandbox | undefined;
    if (state) {
      try {
        box = await Sandbox.connect(state.sandboxId, { apiKey, timeoutMs }).catch(error => {
          if (!(error instanceof GuestUnresponsiveError)) throw error;
          return Sandbox.connect(state.sandboxId, { apiKey, timeoutMs, onResume: 'reboot' });
        });
      } catch (error) {
        // A transient control-plane/network failure must never fork the computer.
        if (!(error instanceof SandboxNotFoundError)) throw error;
      }
    }
    const created = !box;
    const restoring = created || !!state?.restoring;
    box ??= await Sandbox.create(e2bTemplateId, {
      apiKey, timeoutMs, network: { allowPublicTraffic: false }, secure: true, lifecycle: { onTimeout: 'pause' }
    });
    const current = { paused: false, sandboxId: box.sandboxId, trafficAccessToken: box.trafficAccessToken };
    // Persist before bootstrap so a retry reuses this instance after partial startup.
    try {
      if (!box.trafficAccessToken) throw new PublicError(503, 'Private computer access unavailable');
      await savePrivate(this.stateFile, JSON.stringify({ ...current, restoring }));
    } catch (error) {
      // If disk persistence fails, do not accumulate unreachable computers on retries.
      if (created) await box.kill().catch(() => {});
      throw error;
    }
    const connectedAt = Date.now();
    this.renewed = connectedAt;
    this.deadline = connectedAt + timeoutMs;
    // Connecting to a running instance can preserve its previous deadline.
    // Don't budget a fresh hour on a service restart or a lost connection.
    if (!created && !state?.paused) {
      const { endAt } = await box.getInfo();
      this.deadline = endAt.getTime();
      this.renewed = this.deadline - timeoutMs;
      if (endAt.getTime() - Date.now() <= this.leaseReserve()) {
        this.deadline = await this.extendLease(box);
        this.renewed = Date.now();
      }
    }
    await bootstrap(box, restart);
    if (restoring) {
      await this.mirror.restore(box);
      await savePrivate(this.stateFile, JSON.stringify(current));
    }
    if (this.info.sandboxId !== box.sandboxId || !this.started) this.started = connectedAt;
    this.box = box;
  }

  private async ready(restart: boolean) {
    try {
      const box = this.box;
      if (!box || restart || !await box.isRunning({ requestTimeoutMs: 8_000 }).catch(() => false)) {
        await this.open(restart);
      }
      this.touch();
      this.update({
        status: 'ready', sandboxId: this.box!.sandboxId, error: this.backupError,
        desktopReady: true, terminalReady: true, browserCdpReady: true,
        expiresAt: new Date(this.deadline).toISOString()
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
    this.touch();
    if (!this.active) clearTimeout(this.timer);
    if (this.pending) {
      // An explicit restart arriving during a health check still has to run.
      if (restart && !this.restarting) return this.pending.then(() => this.ensure(true));
      return this.pending;
    }
    this.restarting = restart;
    // Defer until pending is installed, even for reentrant status listeners.
    this.pending = Promise.resolve(this.pausing).then(() => this.ready(restart)).finally(() => {
      this.pending = undefined;
      this.schedule();
    });
    return this.pending;
  }

  touch() {
    this.activity++;
    this.info.lastActiveAt = new Date().toISOString();
  }

  private leaseReserve() {
    return Math.min(this.config.sandboxTimeoutMs * 0.9, this.config.sandboxIdleTimeoutMs + 30_000);
  }

  private schedule() {
    clearTimeout(this.timer);
    const box = this.box;
    if (!box || this.stopped || this.pausing) return;
    const { sandboxTimeoutMs: ttl, sandboxIdleTimeoutMs: idle } = this.config;
    const remaining = this.renewed + ttl - Date.now();
    if (this.active) {
      // Only an open operation or socket gets recurring TTL extensions.
      if (!this.renewing) {
        this.timer = setTimeout(() => this.renew(box), Math.max(0, remaining - ttl / 2));
        this.timer.unref();
      }
      return;
    }

    if (this.pending) return;
    // A recently finished operation may have used up most of the lease.
    // Top it up once, leaving time for the final mirror and pause RPC.
    if (remaining < this.leaseReserve()) this.renew(box);
    const epoch = this.activity;
    this.timer = setTimeout(() => {
      const sync = this.pauseIfIdle(box, epoch).finally(() => {
        if (this.syncing === sync) this.syncing = undefined;
      });
      this.syncing = sync;
    }, idle);
    this.timer.unref();
  }

  private async extendLease(box: Sandbox) {
    await box.setTimeout(this.config.sandboxTimeoutMs);
    return (await box.getInfo()).endAt.getTime();
  }

  private renew(box: Sandbox) {
    if (this.renewing || this.stopped || this.box !== box) return;
    const ttl = this.config.sandboxTimeoutMs;
    this.renewing = this.extendLease(box).then(deadline => {
      if (this.box !== box) return;
      this.renewed = Date.now();
      this.deadline = deadline;
      this.update({ expiresAt: new Date(deadline).toISOString() });
    }).catch(() => {
      if (this.box === box) this.update({ error: 'Computer lease extension failed' });
    }).finally(() => {
      this.renewing = undefined;
      if (this.active && !this.stopped && this.box) {
        if (this.box !== box) return this.schedule();
        this.timer = setTimeout(() => this.renew(box), Math.max(1000, this.renewed + ttl / 2 - Date.now()));
        this.timer.unref();
      }
    });
  }

  private async pauseIfIdle(box: Sandbox, epoch: number) {
    await this.snapshot(box);
    await this.renewing;
    // Activity can proceed during the mirror. Only the actual pause and state
    // commit are exclusive with ensure(), which waits for this promise.
    if (this.stopped || this.active || this.pending || this.box !== box || this.activity !== epoch) return;
    await this.pause({ sandboxId: box.sandboxId, trafficAccessToken: box.trafficAccessToken! }, () => box.pause());
  }

  private pause(state: z.infer<typeof stateSchema>, request: () => Promise<boolean>) {
    this.pausing = Promise.resolve().then(async () => {
      // Both SDK pause methods are idempotent and do not resume an already paused guest.
      await request();
      this.box = undefined;
      this.started = 0;
      await savePrivate(this.stateFile, JSON.stringify({ ...state, paused: true }));
      this.update({
        status: 'paused', desktopReady: false, terminalReady: false,
        browserCdpReady: false, expiresAt: null
      });
    }).catch(() => {
      // A failed RPC may still have reached E2B. Reconnect by id on demand.
      this.box = undefined;
      this.update({
        status: 'error', error: 'Computer pause failed', desktopReady: false,
        terminalReady: false, browserCdpReady: false, expiresAt: null
      });
    }).finally(() => { this.pausing = undefined; });
    return this.pausing;
  }

  async observe<T>(action: (box: Sandbox) => Promise<T>): Promise<T> {
    if (!this.box || this.stopped || this.info.status !== 'ready' || this.pausing || this.syncing ||
        Date.now() >= this.deadline) {
      throw new PublicError(503, 'Computer unavailable');
    }
    return action(this.box).catch(error => { throw publicError(error); });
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
    if (!this.box || this.pending || this.pausing || this.stopped || Date.now() >= this.deadline) {
      await this.ensure();
    }
    const box = this.box!;
    this.active++;
    this.touch();
    this.schedule();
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
    } finally {
      this.active--;
      this.touch();
      this.schedule();
    }
  }

  async shutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.pending?.catch(() => {});
    await this.syncing;
    await this.pausing;
    await this.renewing;
    if (this.box) await this.snapshot(this.box);
    this.listeners.clear();
    // Leave the private instance alive for reconnect until its E2B timeout.
  }
}
