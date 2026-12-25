// RUN_E2B_LIVE=1 npm run test -w @manus-next/server -- test/sandbox/live.test.ts
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Sandbox } from 'e2b';
import WebSocket from 'ws';
import { it, expect } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../../src/index.js';
import { loadConfig } from '../../src/config.js';
import { createSandboxService } from '../../src/sandbox/index.js';
import { ROOT } from '../../src/sandbox/common.js';
import { listen } from './http.js';

function handshake(base: string, terminal: boolean) {
  const url = base.replace('http:', 'ws:') + '/api/computer/' + (terminal ? 'terminal/ws' : 'desktop/websockify');
  return new Promise<void>((resolve, reject) => {
    const client = new WebSocket(url, terminal ? ['tty'] : [], { origin: base });
    const timer = setTimeout(fail, 20_000);
    function fail() {
      clearTimeout(timer);
      client.terminate();
      reject(new Error((terminal ? 'ttyd' : 'noVNC') + ' handshake failed'));
    }
    client.once('error', fail);
    client.once('close', fail);
    client.once('open', () => {
      if (terminal && client.protocol !== 'tty') return fail();
      if (terminal) client.send(JSON.stringify({ AuthToken: '', columns: 80, rows: 24 }));
    });
    client.once('message', data => {
      if (terminal ? !data.toString().length : !data.toString().startsWith('RFB ')) return fail();
      clearTimeout(timer);
      client.off('close', fail);
      client.close();
      resolve();
    });
  });
}

it.runIf(process.env.RUN_E2B_LIVE === '1')('private desktop, tty, tools, reconnect and expired-instance recovery', async () => {
  const config = { ...loadConfig(), dataDir: await mkdtemp(path.join(tmpdir(), 'manus-next-')) };
  const state = path.join(config.dataDir, 'sandbox-state.json');
  let service = createSandboxService(config);
  let server = await listen(service);
  const kill = async () => {
    const saved = JSON.parse(await readFile(state, 'utf8'));
    await Sandbox.kill(saved.sandboxId, { apiKey: config.e2bApiKey });
  };
  try {
    const promises = Array.from({ length: 20 }, () => service.ensureReady());
    expect(new Set(promises).size).toBe(1);
    const [info] = await Promise.all(promises);
    expect(info.status).toBe('ready');
    expect(info.templateId).toBe('1m877plubp9cscbsejcd');
    expect((await stat(state)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(state, 'utf8'));
    expect(Boolean(saved.trafficAccessToken)).toBe(true);
    for (const route of ['/api/sandbox/status', info.desktopEmbedUrl, info.terminalEmbedUrl, info.terminalEmbedUrl+'token']) {
      const res = await fetch(server.base + route);
      expect(res.status, route).toBe(200);
      const body = await res.text();
      const all = JSON.stringify([...res.headers]) + body;
      for (const token of [saved.trafficAccessToken, config.e2bApiKey, config.deepseekApiKey, 'e2b-traffic-access-token']) {
        if (token) expect(all.includes(token)).toBe(false);
      }
      if (route === info.desktopEmbedUrl) expect(body.includes('websockify')).toBe(true);
      console.log(route, res.status, body.length, 'characters');
    }
    await handshake(server.base, false);
    await handshake(server.base, true);
    console.log('noVNC RFB greeting and ttyd tty frame received');

    const text = 'shared 你好';
    await service.writeFile('nested/example.txt', text);
    expect((await service.readFile('nested/example.txt')).content === text).toBe(true);
    const stdout: string[] = [], stderr: string[] = [];
    const result = await service.execCommand('pwd; echo log >&2; echo saved > shell.txt; exit 7', {
      cwd: ROOT + '/nested', onStdout: s => stdout.push(s), onStderr: s => stderr.push(s)
    });
    expect(result.exitCode).toBe(7);
    expect(stdout.join('').trim() === ROOT + '/nested' && stderr.join('').includes('log')).toBe(true);
    expect((await service.listFiles('nested')).length).toBe(2);
    const timeout = await service.execCommand('sleep 1; echo late > late.txt', { timeoutMs: 100 });
    expect(timeout.exitCode).toBe(124);
    const write = await fetch(server.base + '/api/sandbox/files/content', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'report.html', content: '<main>ok</main>' })
    });
    expect((await write.json()).ok).toBe(true);
    const report = server.base + '/api/sandbox/files/content?path=report.html';
    expect((await (await fetch(report)).json()).content === '<main>ok</main>').toBe(true);
    const html = await fetch(report + '&raw=1');
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.headers.get('content-security-policy')).toContain('sandbox');
    expect(await html.text()).toBe('<main>ok</main>');
    const tree = await (await fetch(server.base + '/api/sandbox/files')).json();
    expect(tree.entries.some((entry: { name: string }) => entry.name === 'late.txt')).toBe(false);
    const data = new FormData();
    data.append('dir', ROOT + '/nested');
    const content = Buffer.from([0, 42, 255, 11]);
    data.append('file', new Blob([content]), '二进制.png');
    const upload = await fetch(server.base + '/api/sandbox/files/upload', { method: 'POST', body: data });
    expect(upload.status).toBe(200);
    const { path: name } = await upload.json();
    expect(name).toBe(ROOT + '/nested/二进制.png');
    const raw = await fetch(server.base + '/api/sandbox/files/content?raw=1&path=' + encodeURIComponent(name));
    expect(raw.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await raw.arrayBuffer()).equals(content)).toBe(true);
    await service.execCommand('ln -s /tmp outside');
    await expect(service.readFile('outside/test')).rejects.toMatchObject({ status: 400 });
    await expect(service.writeFile('outside/test', 'x')).rejects.toMatchObject({ status: 400 });
    console.log('shell streams and timeout, file IO, HTML preview, upload, raw bytes and symlink checks passed');

    const frame = await (await fetch(server.base + '/api/sandbox/screenshot')).json();
    const png = Buffer.from(await (await fetch(server.base + frame.screenshotUrl)).arrayBuffer());
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 1029]);
    console.log('1280x1029 PNG', png.length, 'bytes');
    const url = 'data:text/html,' + encodeURIComponent('<title>Test</title><input><button onclick="document.body.innerText=document.querySelector(\'input\').value">Submit</button>');
    for (const action of [
      { action: 'navigate', url }, { action: 'type', selector: 'input', text },
      { action: 'click', selector: 'button' }, { action: 'scroll', direction: 'down' },
      { action: 'evaluate', script: 'document.title' }, { action: 'screenshot' }, { action: 'extract' }
    ] as const) {
      const result = await service.browserAction(action);
      expect(result.ok, action.action).toBe(true);
      expect(result.screenshotUrl?.startsWith('/api/sandbox/screenshots/')).toBe(true);
      if (action.action === 'extract') expect(result.content === text).toBe(true);
      if (action.action === 'evaluate') expect(result.content === 'Test').toBe(true);
    }
    for (const action of [
      { action: 'move', x: 50, y: 50 }, { action: 'click', x: 50, y: 50 },
      { action: 'key', key: 'ctrl+l' }, { action: 'type', text: 'test' },
      { action: 'double_click', x: 50, y: 50 }, { action: 'screenshot' }
    ] as const) {
      const result = await service.desktopAction(action);
      expect(result.ok && !!result.screenshotUrl, action.action).toBe(true);
    }
    console.log('7 CDP and 6 X11 actions with replay frames passed');
    expect((await service.restartServices()).sandboxId === info.sandboxId).toBe(true);
    await server.close();
    service = createSandboxService(config);
    server = await listen(service);
    expect((await service.ensureReady()).sandboxId === info.sandboxId).toBe(true);
    await kill();
    const rebuilt = await service.ensureReady();
    expect(rebuilt.status).toBe('ready');
    expect(rebuilt.sandboxId !== info.sandboxId).toBe(true);
    expect((await service.readFile(name)).bytes.equals(content)).toBe(true);
    expect((await service.readFile('nested/shell.txt')).content === 'saved\n').toBe(true);
    console.log('restart, reconnect, replacement and binary + shell file recovery passed');
  } finally {
    try {
      await server.close();
      await kill();
    } finally {
      await rm(config.dataDir, { recursive: true, force: true });
    }
  }
}, 360_000);

// RUN_E2B_LIVE=1 npm run test -w @manus-next/server -- test/sandbox/live.test.ts -t 'idle pause'
it.runIf(process.env.RUN_E2B_LIVE === '1')('idle pause and main-chat wake preserve a live Chromium session', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'manus-idle-'));
  const config = { ...loadConfig(), dataDir, host: '127.0.0.1', port: 0, sandboxIdleTimeoutMs: 15_000 };
  const app = await startServer(config);
  const { sandbox } = app;
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const base = 'http://127.0.0.1:' + address.port;
  const times = new Map<string, number>();
  sandbox.onStatusChange(info => {
    times.set(info.status, Date.now());
    console.log(new Date().toISOString(), info.status);
  });
  const waitFor = async (status: string) => {
    const end = Date.now() + 60_000;
    while (Date.now() < end && sandbox.getInfo().status !== status) await delay(100);
    expect(sandbox.getInfo().status).toBe(status);
  };
  const browser = async () => {
    const result = await sandbox.execCommand('curl -fsS http://127.0.0.1:9222/json/version');
    expect(result.exitCode).toBe(0);
    const url = JSON.parse(result.stdout).webSocketDebuggerUrl;
    expect(Boolean(url)).toBe(true);
    return url;
  };
  try {
    const { sandboxId } = await sandbox.ensureReady();
    const remote = () => Sandbox.getInfo(sandboxId!, { apiKey: config.e2bApiKey });
    expect((await remote()).lifecycle?.onTimeout).toBe('pause');
    const original = await browser();
    await sandbox.writeFile('idle.txt', 'resume me');
    const idleStart = Date.parse(sandbox.getInfo().lastActiveAt!);
    await waitFor('paused');
    expect(times.get('paused')! - idleStart).toBeGreaterThanOrEqual(15_000);
    expect((await remote()).state).toBe('paused');
    expect(await readFile(path.join(dataDir, 'workspace-mirror/idle.txt'), 'utf8')).toBe('resume me');
    const start = Date.now();
    const response = await fetch(base + '/api/sessions/main/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你好，请只回复数字 7，不用执行任务。' })
    });
    expect((await response.json()).accepted).toBe(true);
    const acceptedMs = Date.now() - start;
    await waitFor('ready');
    expect(sandbox.getInfo().sandboxId === sandboxId).toBe(true);
    expect((await remote()).state).toBe('running');
    console.log({
      idleMs: times.get('paused')! - idleStart, acceptedMs,
      reconnectMs: times.get('reconnecting')! - start, readyMs: times.get('ready')! - start
    });
    expect((await sandbox.readFile('idle.txt')).content).toBe('resume me');
    expect(await browser() === original).toBe(true);
    await handshake(base, false);
    await handshake(base, true);
    expect(await app.orchestrator.engine.waitForIdle(30_000)).toBe(true);
    expect(app.orchestrator.engine.store.listTaskRuns('main')).toHaveLength(0);
    expect(app.orchestrator.engine.store.listMessages('main').some(m =>
      m.channel === 'parent_coordinator' && m.content.includes('7'))).toBe(true);
  } finally {
    await app.shutdown();
    const saved = await readFile(path.join(dataDir, 'sandbox-state.json'), 'utf8').catch(() => null);
    if (saved) await Sandbox.kill(JSON.parse(saved).sandboxId, { apiKey: config.e2bApiKey });
    await rm(dataDir, { recursive: true, force: true });
  }
}, 180_000);
