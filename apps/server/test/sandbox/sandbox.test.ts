import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CommandExitError, Sandbox, SandboxNotFoundError } from 'e2b';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AppConfig } from '../../src/config.js';
import { createSandboxService } from '../../src/sandbox/index.js';
import { ROOT } from '../../src/sandbox/common.js';
import { mime, workspacePath } from '../../src/sandbox/files.js';
import { listen } from './http.js';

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
    getHost: vi.fn((port: number) => port + '.computer.invalid'),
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
    e2bTemplateName: 'test', sandboxTimeoutMs: 60_000, publicOrigin: 'https://workbench.invalid'
  } as AppConfig;
  box = fakeSandbox();
  vi.spyOn(Sandbox, 'create').mockResolvedValue(asSandbox(box));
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
    apiKey: config.e2bApiKey, network: { allowPublicTraffic: false }, secure: true, timeoutMs: 60_000
  });
  const file = path.join(config.dataDir, 'sandbox-state.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8')).trafficAccessToken).toBe(box.trafficAccessToken);
  await service.shutdown();
  service = createSandboxService(config);
  expect((await service.ensureReady()).sandboxId).toBe(box.sandboxId);
  expect(Sandbox.create).toHaveBeenCalledTimes(1);
  expect(Sandbox.connect).toHaveBeenCalledTimes(1);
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

it('renews before expiry, checks for lost instances and stops timers at shutdown', async () => {
  vi.useFakeTimers();
  await service.ensureReady();
  await vi.advanceTimersByTimeAsync(40_001);
  expect(box.setTimeout).toHaveBeenCalledWith(60_000);
  await service.shutdown();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(box.setTimeout).toHaveBeenCalledTimes(1);
  await expect(service.ensureReady()).rejects.toMatchObject({ status: 503 });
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
