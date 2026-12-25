import { CommandExitError, TimeoutError } from 'e2b';
import type { AppConfig } from '../config.js';
import type { SandboxService } from '../contracts.js';
import { Actions } from './actions.js';
import { ROOT } from './common.js';
import { bytes, list, mime, workspacePath } from './files.js';
import { Computer } from './lifecycle.js';
import { createProxy } from './proxy.js';
import { registerApi } from './routes.js';

export function createSandboxService(config: AppConfig): SandboxService {
  const computer = new Computer(config);
  const actions = new Actions(computer, config.dataDir);
  const proxy = createProxy(computer, config);

  const service: SandboxService = {
    getInfo: () => computer.getInfo(),
    ensureReady: () => computer.ensure(),
    restartServices: () => computer.ensure(true),
    onStatusChange: listener => computer.subscribe(listener),

    execCommand: (command, options = {}) => options.passive
    ? computer.observe(box => box.commands.run(command, { timeoutMs: options.timeoutMs, cwd: ROOT }))
    : computer.use(async box => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      const signal = options.signal;
      if (signal?.aborted) return { stdout: '', stderr: 'Command aborted', exitCode: 143 };

      let proc: {
        pid: number;
        wait(): Promise<{ stdout: string; stderr: string; exitCode: number }>;
        disconnect(): Promise<void>;
      } | undefined;
      let abortRequested = false;
      let killPromise: Promise<void> | undefined;

      // Aborting the SDK stream only disconnects it and handle.kill() signals just the
      // `timeout` wrapper PID. GNU `timeout` leads its own process group (PGID = handle.pid),
      // so signal that negative PGID to reap bash and all descendant processes together.
      // The kill RPC intentionally runs without `signal` so caller cancellation never aborts it.
      const killGroup = (): Promise<void> => {
        if (!proc) return Promise.resolve();
        if (killPromise) return killPromise;
        const pid = proc.pid;
        killPromise = (async () => {
          if (!Number.isInteger(pid) || pid <= 1) return;
          await box.commands.run(
            `kill -TERM -- -${pid} 2>/dev/null || true; sleep 0.2; kill -KILL -- -${pid} 2>/dev/null || true`,
            { timeoutMs: 5_000 }
          ).catch(() => {});
        })();
        return killPromise;
      };

      const onAbort = () => {
        abortRequested = true;
        void killGroup();
      };

      try {
        signal?.addEventListener('abort', onAbort, { once: true });
        // The SDK deadline is a transport deadline. Stop the actual guest
        // process group first, allowing time to flush output and exit status.
        proc = await box.commands.run(command, {
          background: true,
          shell: ['/usr/bin/timeout', '--kill-after=1s', String(timeoutMs / 1000), '/bin/bash', '-c'],
          cwd: options.cwd ?? ROOT, timeoutMs: timeoutMs > 0 ? timeoutMs + 5_000 : 0,
          onStdout: options.onStdout, onStderr: options.onStderr
        });
        // Abort may have fired during the start handshake before `proc` was assigned.
        if (signal?.aborted) {
          abortRequested = true;
          void killGroup();
        }
        const { stdout, stderr, exitCode } = await proc.wait();
        if (abortRequested) {
          return { stdout, stderr: stderr || 'Command aborted', exitCode: exitCode || 143 };
        }
        return { stdout, stderr, exitCode };
      } catch (error) {
        if (abortRequested || signal?.aborted) {
          return { stdout: '', stderr: 'Command aborted', exitCode: 143 };
        }
        if (error instanceof CommandExitError) {
          const stderr = error.stderr || (error.exitCode === 124 ? 'Command timed out' : '');
          return { stdout: error.stdout, stderr, exitCode: error.exitCode };
        }
        if (error instanceof TimeoutError && error.constructor === TimeoutError) {
          return { stdout: '', stderr: 'Command timed out', exitCode: 124 };
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted || abortRequested) {
          abortRequested = true;
          await killGroup();
        }
        if (proc) await proc.disconnect().catch(() => {});
        await computer.snapshot(box);
      }
    }),

    async readFile(input) {
      const file = workspacePath(input);
      const data = await computer.use(box => bytes(box, file));
      return { content: data.toString('utf8'), bytes: data, sizeBytes: data.length, mimeType: mime(file) };
    },
    async writeFile(input, content) {
      const file = workspacePath(input);
      const data = Buffer.from(content);
      await computer.use(box => computer.mirror.write(box, file, data));
      return { path: file, sizeBytes: data.length };
    },
    async listFiles(input = ROOT) {
      const directory = workspacePath(input, true);
      return computer.use(box => list(box, directory));
    },
    browserAction: input => actions.perform(input, 'browser'),
    desktopAction: input => actions.perform(input, 'desktop'),
    captureScreenshot: () => actions.capture(),

    registerRoutes(app) {
      proxy.register(app);
      registerApi(app, service, computer, config.dataDir);
    },
    handleUpgrade: proxy.upgrade,
    async shutdown() {
      proxy.close();
      await computer.shutdown();
    }
  };
  return service;
}
