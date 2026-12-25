import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommandExitError, GuestUnresponsiveError, Sandbox, SandboxNotFoundError } from 'e2b';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { startServer } from '../../src/index.js';
import { DeepSeekClient } from '../../src/orchestrator/llm.js';
import { makeTestConfig, textResult } from '../orchestrator/helpers.js';
import { DEFAULT_MANUS_SKILLS } from '@manus-next/shared';
import type { AppConfig } from '../../src/config.js';
import { createSandboxService } from '../../src/sandbox/index.js';
import { ROOT } from '../../src/sandbox/common.js';
import { mime, workspacePath } from '../../src/sandbox/files.js';
import { listen } from './http.js';

// Route the proxy's outbound socket to an in-process echo server.
const remote = vi.hoisted(() => ({ url: '' }));
vi.mock('ws', async importOriginal => {
  const ws = await importOriginal<typeof import('ws')>();
  return {
    ...ws,
    WebSocket: class extends ws.WebSocket {
      constructor(url: string, protocols: string[], options: WebSocket.ClientOptions) {
        super(url.startsWith('wss://') ? remote.url : url, protocols, options);
      }
    }
  };
});

function fakeSandbox() {
  let nextPid = 4100;
  const startHandle = vi.fn(async (_command: string, _opts?: Record<string, unknown>) => {
    const pid = nextPid++;
    return {
      pid,
      wait: vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })),
      disconnect: vi.fn(async () => {})
    };
  });
  const fileRun = vi.fn(async (_command: string, opts?: { envs?: Record<string, string> }) => {
    const request = opts?.envs?.FILE_REQUEST;
    const op = request ? JSON.parse(request)[0] : '';
    return { exitCode: 0, stdout: op === 'scan' || op === 'list' ? '[]' : '{}', stderr: '' };
  });
  const run = vi.fn(async (command: string, opts?: { envs?: Record<string, string>; background?: boolean } & Record<string, unknown>) => {
    if (opts?.background === true) return startHandle(command, opts);
    return fileRun(command, opts);
  });
  return {
    sandboxId: randomUUID(), trafficAccessToken: randomUUID(),
    startHandle, fileRun,
    commands: { run },
    files: {
      write: vi.fn(), remove: vi.fn(async () => {}), read: vi.fn(async () => Buffer.from('test'))
    },
    getInfo: vi.fn(async () => ({ endAt: new Date(Date.now() + 3_600_000) })),
    getHost: vi.fn((port: number) => port + '.computer.invalid'),
    pause: vi.fn(async () => true),
    setTimeout: vi.fn(async () => {}), isRunning: vi.fn(async () => true)
  };
}

let box: ReturnType<typeof fakeSandbox>;
let config: AppConfig;
let service: ReturnType<typeof createSandboxService>;
let server: Awaited<ReturnType<typeof listen>> | undefined;
const asSandbox = (fake: typeof box) => fake as unknown as Sandbox;

beforeEach(async () => {
  config = {
    dataDir: await mkdtemp(path.join(tmpdir(), 'computer-test-')),
    e2bApiKey: randomUUID(), deepseekApiKey: randomUUID(), e2bTemplateId: 'template',
    e2bTemplateName: 'test', sandboxTimeoutMs: 3_600_000, sandboxIdleTimeoutMs: 600_000, publicOrigin: 'https://workbench.invalid'
  } as AppConfig;
  box = fakeSandbox();
  vi.spyOn(Sandbox, 'create').mockResolvedValue(asSandbox(box));
  vi.spyOn(Sandbox, 'pause').mockResolvedValue(true);
  vi.spyOn(Sandbox, 'connect').mockResolvedValue(asSandbox(box));
  service = createSandboxService(config);
});

afterEach(async () => {
  vi.useRealTimers();
  if (server) await server.close();
  else await service.shutdown();
  server = undefined;
  vi.restoreAllMocks();
  await rm(config.dataDir, { recursive: true, force: true });
});

it('coalesces startup, broadcasts copies, persists a private state and reuses it after restart', async () => {
  const states: string[] = [];
  const stop = service.onStatusChange(info => {
    states.push(info.status);
    info.status = 'paused';
  });
  const all = Array.from({ length: 64 }, () => service.ensureReady());
  expect(new Set(all).size).toBe(1);
  await Promise.all(all);
  stop();
  expect(states).toEqual(['booting', 'ready']);
  expect(service.getInfo().status).toBe('ready');
  expect(Sandbox.create).toHaveBeenCalledWith('template', {
    apiKey: config.e2bApiKey, network: { allowPublicTraffic: false }, secure: true, timeoutMs: 3_600_000,
    lifecycle: { onTimeout: 'pause' }
  });
  const file = path.join(config.dataDir, 'sandbox-state.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8')).trafficAccessToken).toBe(box.trafficAccessToken);
  await service.shutdown();
  service = createSandboxService(config);
  expect(service.getInfo()).toMatchObject({ status: 'paused', sandboxId: box.sandboxId });
  expect(Sandbox.connect).not.toHaveBeenCalled();
  expect((await service.ensureReady()).sandboxId).toBe(box.sandboxId);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
});

it('pauses a still-running saved guest after cold idle without opening it', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  await service.shutdown();
  service = createSandboxService(config);
  const state = path.join(config.dataDir, 'sandbox-state.json');
  await vi.advanceTimersByTimeAsync(599_999);
  expect(Sandbox.pause).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(Sandbox.pause).toHaveBeenCalledWith(box.sandboxId, { apiKey: config.e2bApiKey });
  await service.shutdown();
  expect(JSON.parse(await readFile(state, 'utf8')).paused).toBe(true);
  service = createSandboxService(config);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(Sandbox.pause).toHaveBeenCalledTimes(1);
  expect(Sandbox.connect).not.toHaveBeenCalled();
  expect(box.setTimeout).not.toHaveBeenCalled();
});

it('cancels cold idle on activity and serializes a wake behind an in-flight cold pause', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  await service.shutdown();
  service = createSandboxService(config);
  await vi.advanceTimersByTimeAsync(450_000);
  await service.ensureReady();
  await vi.advanceTimersByTimeAsync(150_000);
  expect(Sandbox.pause).not.toHaveBeenCalled();
  await service.shutdown();
  service = createSandboxService(config);
  const pause = Promise.withResolvers<boolean>();
  vi.mocked(Sandbox.pause).mockImplementationOnce(() => pause.promise);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(Sandbox.pause).toHaveBeenCalledTimes(1);
  const wake = service.ensureReady();
  await vi.advanceTimersByTimeAsync(1);
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
  pause.resolve(true);
  expect(await wake).toMatchObject({ status: 'ready', sandboxId: box.sandboxId });
  expect(Sandbox.connect).toHaveBeenCalledTimes(2);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
});

it('uses the remote deadline after reconnect and tops up a short lease once', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  await service.shutdown();
  const deadline = new Date(Date.now() + 700_000);
  box.getInfo.mockResolvedValueOnce({ endAt: deadline });
  service = createSandboxService(config);
  expect((await service.ensureReady()).expiresAt).toBe(deadline.toISOString());
  expect(box.setTimeout).not.toHaveBeenCalled();
  await service.shutdown();

  service = createSandboxService(config);
  box.getInfo.mockResolvedValueOnce({ endAt: new Date(Date.now() + 120_000) });
  await service.ensureReady();
  expect(box.setTimeout).toHaveBeenCalledWith(config.sandboxTimeoutMs);
  await vi.advanceTimersByTimeAsync(600_000);
  await vi.waitFor(() => expect(service.getInfo().status).toBe('paused'));
  expect(box.setTimeout).toHaveBeenCalledTimes(1);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
});

it('honors a capped extension and checks the expired handle before the next file action', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  await service.shutdown();
  service = createSandboxService(config);
  const endAt = new Date(Date.now() + 90_000);
  box.getInfo.mockResolvedValueOnce({ endAt }).mockResolvedValueOnce({ endAt });
  expect((await service.ensureReady()).expiresAt).toBe(endAt.toISOString());
  await vi.advanceTimersByTimeAsync(91_000);
  expect(box.setTimeout).toHaveBeenCalledTimes(1);
  await expect(service.execCommand('scan', { passive: true })).rejects.toMatchObject({ status: 503 });
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
  box.isRunning.mockResolvedValueOnce(false);
  await service.listFiles();
  expect(Sandbox.connect).toHaveBeenCalledTimes(2);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
});

it('retains the instance on transient errors and restores a mirror after confirmed expiry', async () => {
  await service.writeFile('dir/artifact.md', 'hello');
  box.isRunning.mockResolvedValue(false);
  vi.mocked(Sandbox.connect).mockRejectedValueOnce(new Error(config.e2bApiKey));
  await expect(service.ensureReady()).rejects.toThrow('Computer operation failed');
  expect(JSON.stringify(service.getInfo())).not.toContain(config.e2bApiKey);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
  const next = fakeSandbox();
  vi.mocked(Sandbox.connect).mockRejectedValueOnce(new SandboxNotFoundError('expired'));
  vi.mocked(Sandbox.create).mockResolvedValueOnce(asSandbox(next));
  expect((await service.ensureReady()).sandboxId).toBe(next.sandboxId);
  expect(next.files.write).toHaveBeenCalledWith(expect.stringMatching(/^\/tmp\//), Buffer.from('hello'));
  expect(Sandbox.create).toHaveBeenCalledTimes(2);
});

it('pauses at ten minutes, broadcasts, persists and resumes the same instance after restart', async () => {
  vi.useFakeTimers();
  const states: string[] = [];
  service.onStatusChange(info => states.push(info.status));
  await service.ensureReady();
  await vi.advanceTimersByTimeAsync(599_999);
  expect(box.pause).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(service.getInfo().status).toBe('paused'));
  expect(states).toEqual(['booting', 'ready', 'paused']);
  expect(service.getInfo()).toMatchObject({
    desktopReady: false, terminalReady: false, browserCdpReady: false, expiresAt: null
  });
  const file = path.join(config.dataDir, 'sandbox-state.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
    sandboxId: box.sandboxId, trafficAccessToken: box.trafficAccessToken, paused: true
  });
  await service.shutdown();
  service = createSandboxService(config);
  await vi.advanceTimersByTimeAsync(7_200_000);
  expect(box.setTimeout).not.toHaveBeenCalled();
  expect(box.pause).toHaveBeenCalledTimes(1);
  expect(Sandbox.pause).not.toHaveBeenCalled();
  expect(Sandbox.connect).not.toHaveBeenCalled();
  box.trafficAccessToken = randomUUID();
  vi.mocked(Sandbox.connect).mockRejectedValueOnce(new GuestUnresponsiveError('unresponsive'));
  await service.ensureReady();
  expect(Sandbox.connect).toHaveBeenLastCalledWith(box.sandboxId, expect.objectContaining({ onResume: 'reboot' }));
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
    paused: false, sandboxId: box.sandboxId, trafficAccessToken: box.trafficAccessToken
  });
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
});

it('cancels a pause during the mirror, then queues concurrent wakes behind a committed pause', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  const scan = Promise.withResolvers<Awaited<ReturnType<typeof box.fileRun>>>();
  box.fileRun.mockImplementationOnce(() => scan.promise);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(box.fileRun).toHaveBeenCalledTimes(2);
  await service.ensureReady();
  scan.resolve({ exitCode: 0, stdout: '[]', stderr: '' });
  await vi.advanceTimersByTimeAsync(599_999);
  expect(box.pause).not.toHaveBeenCalled();
  const pause = Promise.withResolvers<boolean>();
  box.pause.mockImplementationOnce(() => pause.promise);
  await vi.advanceTimersByTimeAsync(1);
  expect(box.pause).toHaveBeenCalledTimes(1);
  const wake = service.ensureReady();
  const files = service.listFiles();
  await vi.advanceTimersByTimeAsync(1);
  expect(Sandbox.connect).not.toHaveBeenCalled();
  pause.resolve(true);
  expect(await wake).toMatchObject({ status: 'ready', sandboxId: box.sandboxId });
  await files;
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
});

it('protects long commands, renews only in use and starts idle time at completion', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  const exit = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
  box.startHandle.mockResolvedValueOnce({
    pid: 4400, wait: vi.fn(() => exit.promise), disconnect: vi.fn(async () => {})
  });
  const command = service.execCommand('sleep 2000', { timeoutMs: 3_000_000 });
  await vi.advanceTimersByTimeAsync(2_000_000);
  expect(box.setTimeout).toHaveBeenCalledWith(3_600_000);
  expect(box.getInfo).toHaveBeenCalledTimes(1);
  expect(box.pause).not.toHaveBeenCalled();
  exit.resolve({ exitCode: 0, stdout: '', stderr: '' });
  await command;
  await vi.advanceTimersByTimeAsync(599_999);
  expect(box.pause).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(box.pause).toHaveBeenCalledTimes(1);
  await service.shutdown();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(box.setTimeout).toHaveBeenCalledTimes(1);
  await expect(service.ensureReady()).rejects.toMatchObject({ status: 503 });
});

it.each(['desktop/websockify', 'terminal/ws'])('keeps %s active until disconnect', async endpoint => {
  const echo = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(echo, 'listening');
  const address = echo.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  remote.url = 'ws://127.0.0.1:' + address.port;
  echo.on('connection', ws => ws.on('message', data => ws.send(data)));
  server = await listen(service);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const client = new WebSocket(server.base.replace('http:', 'ws:') + '/api/computer/' + endpoint,
    [endpoint.startsWith('terminal') ? 'tty' : 'binary']);
  try {
    await once(client, 'open');
    const before = service.getInfo().lastActiveAt;
    await vi.advanceTimersByTimeAsync(1_900_000);
    expect(box.setTimeout).toHaveBeenCalledTimes(1);
    expect(box.pause).not.toHaveBeenCalled();
    client.send('input');
    await once(client, 'message');
    expect(service.getInfo().lastActiveAt).not.toBe(before);
    const disconnected = once([...echo.clients][0], 'close');
    client.close();
    await disconnected;
    await vi.advanceTimersByTimeAsync(599_999);
    expect(box.pause).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(box.pause).toHaveBeenCalledTimes(1);
  } finally {
    client.terminate();
    echo.close();
  }
});

it('keeps health, status and skills passive before, during and after a live catalog scan', async () => {
  const app = await startServer(makeTestConfig({ ...config, port: 0 }));
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const base = 'http://127.0.0.1:' + address.port;
  const observe = async () => {
    for (const route of ['health', 'sandbox/status', 'sessions', 'memories', 'goals', 'automations', 'artifacts']) {
      expect((await fetch(base + '/api/' + route)).status).toBe(200);
    }
    return (await (await fetch(base + '/api/skills')).json()).skills;
  };
  try {
    expect(await observe()).toEqual(DEFAULT_MANUS_SKILLS);
    expect(Sandbox.create).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const ready = await app.sandbox.ensureReady();
    await vi.advanceTimersByTimeAsync(590_000);
    box.fileRun.mockResolvedValueOnce({ stdout: '@@MANUS_NEXT_SKILL@@extra-skill\nBody', stderr: '', exitCode: 0 });
    expect(await observe()).toHaveLength(DEFAULT_MANUS_SKILLS.length + 1);
    expect(app.sandbox.getInfo().lastActiveAt).toBe(ready.lastActiveAt);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(app.sandbox.getInfo().status).toBe('paused'));
    expect(await observe()).toEqual(DEFAULT_MANUS_SKILLS);
    expect(box.setTimeout).not.toHaveBeenCalled();
    expect(Sandbox.connect).not.toHaveBeenCalled();

    vi.spyOn(DeepSeekClient.prototype, 'complete').mockResolvedValue(textResult('你好'));
    const post = await fetch(base + '/api/sessions/main/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好' })
    });
    expect((await post.json()).accepted).toBe(true);
    await vi.waitFor(() => expect(app.sandbox.getInfo().status).toBe('ready'));
    expect(app.sandbox.getInfo().sandboxId).toBe(ready.sandboxId);
    expect(Sandbox.connect).toHaveBeenCalledTimes(1);
    expect(Sandbox.create).toHaveBeenCalledTimes(1);
    expect(app.orchestrator.engine.store.listTaskRuns('main')).toHaveLength(0);
  } finally {
    await app.shutdown();
  }
});

it('coalesces restart requests arriving during a health check without losing the restart', async () => {
  await service.ensureReady();
  await Promise.all([service.ensureReady(), service.restartServices(), service.restartServices()]);
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
  expect(box.commands.run.mock.calls.filter(([, opts]) => opts?.envs?.RESTART === 'yes')).toHaveLength(1);
});

it('rejects remote paths outside the mirror and retries on the next snapshot', async () => {
  await service.ensureReady();
  const result = { exitCode: 0, stderr: '', stdout: '' };
  box.fileRun.mockResolvedValueOnce({
    ...result, stdout: JSON.stringify([['../sandbox-state.json', '1:4']])
  }).mockResolvedValueOnce({ ...result, stdout: '[]' });
  await service.execCommand('true');
  expect(service.getInfo().error).toContain('backup incomplete');
  expect(box.files.read).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(path.join(config.dataDir, 'sandbox-state.json'), 'utf8')).sandboxId)
    .toBe(box.sandboxId);
  await service.execCommand('true');
  expect(service.getInfo().error).toBeNull();
});

it('retains a state during bootstrap failure, redacts SDK errors and releases the lock', async () => {
  box.commands.run.mockRejectedValueOnce(new Error(box.trafficAccessToken));
  server = await listen(service);
  const fail = await fetch(server.base + '/api/sandbox/ensure', { method: 'POST' });
  expect(fail.status).toBe(502);
  expect(await fail.text()).not.toContain(box.trafficAccessToken);
  const retry = await fetch(server.base + '/api/sandbox/ensure', { method: 'POST' });
  expect((await retry.json()).sandbox.status).toBe('ready');
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
});

it('captures unsuccessful shell output and only copies changes during successive snapshots', async () => {
  await service.ensureReady();
  const scan = { exitCode: 0, stderr: '', stdout: JSON.stringify([['result.txt','1:4']]) };
  box.startHandle
    .mockImplementationOnce(async () => ({
      pid: 4201,
      wait: vi.fn(async () => { throw new CommandExitError({ stdout: 'out', stderr: 'err', exitCode: 9 }); }),
      disconnect: vi.fn(async () => {})
    }))
    .mockImplementationOnce(async () => ({
      pid: 4202,
      wait: vi.fn(async () => ({ ...scan, stdout: 'second' })),
      disconnect: vi.fn(async () => {})
    }));
  box.fileRun
    .mockResolvedValueOnce(scan)
    .mockResolvedValueOnce({ ...scan, stdout: '{}' })
    .mockResolvedValueOnce(scan);
  expect(await service.execCommand('false')).toEqual({ stdout: 'out', stderr: 'err', exitCode: 9 });
  expect((await service.execCommand('true')).stdout).toBe('second');
  expect(box.files.read).toHaveBeenCalledTimes(1);
  expect(await readFile(path.join(config.dataDir, 'workspace-mirror/result.txt'), 'utf8')).toBe('test');
});

it('kills the guest command process group on abort without passing the aborted signal to the kill RPC', async () => {
  await service.ensureReady();
  const waitDeferred = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
  const disconnect = vi.fn(async () => {});
  box.startHandle.mockImplementationOnce(async () => ({
    pid: 4321,
    wait: vi.fn(() => waitDeferred.promise),
    disconnect
  }));

  const controller = new AbortController();
  const pending = service.execCommand('sleep 300', { signal: controller.signal, timeoutMs: 300_000 });
  await vi.waitFor(() => expect(box.startHandle).toHaveBeenCalledTimes(1));

  controller.abort(new Error('user stop'));
  // Simulate the guest process group exiting after the TERM/KILL signal.
  await vi.waitFor(() => {
    const killCall = box.fileRun.mock.calls.find(([cmd]) => String(cmd).includes('kill -KILL -- -4321'));
    expect(killCall).toBeDefined();
    expect(killCall?.[0]).toContain('kill -TERM -- -4321');
    expect(killCall?.[1]).toEqual({ timeoutMs: 5_000 });
    waitDeferred.resolve({ exitCode: 143, stdout: '', stderr: 'Terminated' });
  });

  const result = await pending;
  expect(result.exitCode).toBe(143);
  expect(disconnect).toHaveBeenCalled();
  expect(service.getInfo().status).toBe('ready');
});

it('kills the process group even when abort fires during the start handshake', async () => {
  await service.ensureReady();
  const startDeferred = Promise.withResolvers<Awaited<ReturnType<typeof box.startHandle>>>();
  const disconnect = vi.fn(async () => {});
  box.startHandle.mockImplementationOnce(() => startDeferred.promise);

  const controller = new AbortController();
  const pending = service.execCommand('sleep 120', { signal: controller.signal, timeoutMs: 120_000 });
  await vi.waitFor(() => expect(box.startHandle).toHaveBeenCalledTimes(1));
  controller.abort(new Error('stop during handshake'));

  startDeferred.resolve({
    pid: 4322,
    wait: vi.fn(async () => ({ exitCode: 143, stdout: '', stderr: '' })),
    disconnect
  });

  const result = await pending;
  expect(result.exitCode).toBe(143);
  const killCmds = box.fileRun.mock.calls
    .map(([cmd]) => String(cmd))
    .filter(cmd => cmd.includes('kill -'));
  expect(killCmds).toHaveLength(1);
  expect(killCmds[0]).toContain('-4322');
  expect(disconnect).toHaveBeenCalled();
});

it('never spawns a guest command when the abort signal is already aborted', async () => {
  await service.ensureReady();
  box.startHandle.mockClear();
  box.fileRun.mockClear();
  const controller = new AbortController();
  controller.abort();
  const result = await service.execCommand('touch should-not-exist', { signal: controller.signal });
  expect(result.exitCode).toBe(143);
  expect(box.startHandle).not.toHaveBeenCalled();
  expect(box.fileRun.mock.calls.some(([cmd]) => String(cmd).includes('kill -'))).toBe(false);
});

it('normalizes workspace paths and reports safe MIME types', () => {
  expect(workspacePath('dir/./file.html')).toBe(ROOT + '/dir/file.html');
  expect(workspacePath(ROOT, true)).toBe(ROOT);
  expect(mime('index.html')).toBe('text/html');
  expect(mime('guide.md')).toBe('text/markdown');
  expect(mime('example.ts')).toBe('text/plain');
  expect(mime('report.pdf')).toBe('application/pdf');
});

it('rejects invalid file, upload and screenshot paths before contacting E2B', async () => {
  server = await listen(service);
  const base = server.base + '/api/sandbox';
  for (const bad of ['/etc/passwd', '../x', ROOT + '-other/x', 'a/../b', 'a\0b', '..\\x', '']) {
    const response = await fetch(base + '/files/content?raw=1&path=' + encodeURIComponent(bad));
    expect(response.status).toBe(400);
  }
  const post = await fetch(base + '/files/content', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '../bad', content: 'no' })
  });
  expect(post.status).toBe(400);
  const form = new FormData();
  form.append('file', new Blob(['x']), '../test.txt');
  expect((await fetch(base + '/files/upload', { method: 'POST', body: form })).status).toBe(400);
  expect((await fetch(base + '/screenshots/sandbox-state.json')).status).toBe(404);
  expect(Sandbox.create).not.toHaveBeenCalled();
});

it('passes only the private target header and blocks reflected data, redirects and upstream errors', async () => {
  server = await listen(service);
  const localFetch = globalThis.fetch;
  const upstream = vi.spyOn(globalThis, 'fetch');
  const url = server.base + '/api/computer/desktop/desktop.html?view=1';
  upstream.mockResolvedValueOnce(new Response('<html>', { headers: {
    'x-frame-options': 'DENY', 'set-cookie': 'foo=bar', 'content-security-policy': "frame-ancestors 'none'",
    'x-echo': box.trafficAccessToken, 'content-type': 'text/html'
  } }));
  const response = await localFetch(url, { headers: { cookie: 'private', 'e2b-traffic-access-token': 'spoofed' } });
  expect(await response.text()).toBe('<html>');
  const [target, opts] = upstream.mock.calls[0];
  expect(String(target)).toBe('https://6080.computer.invalid/desktop.html?view=1');
  expect(opts?.redirect).toBe('manual');
  expect(opts?.headers).toEqual({ 'e2b-traffic-access-token': box.trafficAccessToken, 'accept-encoding': 'identity' });
  for (const name of ['x-echo', 'x-frame-options', 'content-security-policy', 'set-cookie']) {
    expect(response.headers.has(name)).toBe(false);
  }
  for (const unsafe of [new Response(box.trafficAccessToken), new Response(config.e2bApiKey),
    new Response('', { status: 302, headers: { location: 'https://elsewhere.invalid' } }),
    new Response(config.deepseekApiKey, { status: 500 })]) {
    upstream.mockResolvedValueOnce(unsafe);
    const blocked = await localFetch(url);
    expect(blocked.status).toBe(502);
    expect(await blocked.text()).toBe('Bad Gateway');
  }
});

it('rejects foreign-origin WebSocket upgrades without opening a computer', async () => {
  server = await listen(service);
  const url = server.base.replace('http:', 'ws:') + '/api/computer/terminal/ws';
  const status = await new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, ['tty'], { origin: 'https://other.invalid' });
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode!);
    });
  });
  expect(status).toBe(403);
  expect(Sandbox.create).not.toHaveBeenCalled();
});
