// RUN_E2B_LIVE=1 npm run test -w @manus-next/server -- test/sandbox/live.test.ts
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Sandbox } from 'e2b';
import WebSocket from 'ws';
import { it, expect } from 'vitest';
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
