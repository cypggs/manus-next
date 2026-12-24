#!/usr/bin/env node
/**
 * Manus Next — Full-Stack Live E2E Acceptance Suite (CAS-268)
 *
 * Exercises a running Manus Next deployment (default https://manus.cypggs.com) against
 * REAL DeepSeek models and the REAL shared E2B sandbox — no mocks.
 *
 * Usage:
 *   node scripts/verify-e2e.mjs [--base-url https://manus.cypggs.com] [--report ./e2e-report.json] [--only 1,2,3,4]
 *   BASE_URL=http://127.0.0.1:3900 node scripts/verify-e2e.mjs
 *
 * Security:
 *   - Never reads, prints, or transmits local API keys or e2b-traffic-access-token values.
 *   - Only talks to the public HTTP(S) and WebSocket endpoints of BASE_URL.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(__dirname, '../apps/server/package.json'));
const { WebSocket } = require('ws');

// ----------------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = {
    baseUrl: process.env.BASE_URL || 'https://manus.cypggs.com',
    report: '',
    only: null
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base-url') out.baseUrl = argv[++i];
    else if (a === '--report') out.report = argv[++i];
    else if (a === '--only') out.only = new Set(argv[++i].split(',').map((s) => Number(s.trim())));
  }
  out.baseUrl = out.baseUrl.replace(/\/+$/, '');
  return out;
}

const ARGS = parseArgs(process.argv);
const BASE_URL = ARGS.baseUrl;
const WS_ORIGIN = BASE_URL;
const RUN_TAG = Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------------------- HTTP helpers

async function request(pathname, { method = 'GET', body, headers = {}, timeoutMs = 30_000, form } = {}) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' };
  if (form) {
    init.body = form;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE_URL + pathname, init);
  return res;
}

async function json(pathname, opts = {}) {
  const res = await request(pathname, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${opts.method || 'GET'} ${pathname} -> HTTP ${res.status} (non-JSON: ${text.slice(0, 160)})`);
  }
  if (!res.ok) {
    throw new Error(`${opts.method || 'GET'} ${pathname} -> HTTP ${res.status}: ${JSON.stringify(data).slice(0, 240)}`);
  }
  return { status: res.status, headers: res.headers, data };
}

async function poll(fn, { timeoutMs = 60_000, intervalMs = 1_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

async function getSession(id) {
  return (await json(`/api/sessions/${encodeURIComponent(id)}`)).data;
}

async function postMessage(sessionId, content, extra = {}) {
  const t0 = Date.now();
  const { data } = await json(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    body: { content, ...extra }
  });
  return { sentAt: t0, data };
}

function isTerminal(status) {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

// ----------------------------------------------------------------------------- SSE collector

class SseCollector {
  constructor() {
    this.events = [];
    this.connected = false;
    this.controller = new AbortController();
    this.done = this.run().catch((err) => {
      if (!this.controller.signal.aborted) this.error = err.message;
    });
  }

  async run() {
    const res = await fetch(BASE_URL + '/api/events', {
      headers: { accept: 'text/event-stream' },
      signal: this.controller.signal
    });
    assert.equal(res.status, 200, `SSE /api/events status should be 200, got ${res.status}`);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart());
        if (!dataLines.length) continue;
        try {
          const ev = JSON.parse(dataLines.join('\n'));
          this.events.push({ at: Date.now(), ev });
          if (ev.type === 'connected') this.connected = true;
        } catch {
          /* ignore non-JSON heartbeat lines */
        }
      }
    }
  }

  close() {
    this.controller.abort();
  }
}

// ----------------------------------------------------------------------------- WebSocket helpers

function connectWs(pathname, protocol) {
  const url = new URL(BASE_URL);
  const wsUrl = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}${pathname}`;
  const ws = new WebSocket(wsUrl, protocol ? [protocol] : [], {
    origin: WS_ORIGIN,
    handshakeTimeout: 15_000,
    perMessageDeflate: false
  });
  return ws;
}

/** Minimal RFB 3.8 client handshake (banner -> security None -> ClientInit -> ServerInit). */
async function verifyRfbHandshake() {
  const ws = connectWs('/api/computer/desktop/websockify', 'binary');
  let buf = Buffer.alloc(0);
  const waiters = [];
  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (buf.length >= w.n) {
        const out = buf.subarray(0, w.n);
        buf = buf.subarray(w.n);
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(out);
      }
    }
  };
  ws.on('message', (d) => {
    buf = Buffer.concat([buf, Buffer.from(d)]);
    flush();
  });
  ws.on('error', (e) => {
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(e);
    }
  });
  const readExact = (n) =>
    new Promise((resolve, reject) => {
      const w = { n, resolve, reject };
      w.timer = setTimeout(() => reject(new Error(`RFB timed out waiting for ${n} bytes (have ${buf.length})`)), 12_000);
      waiters.push(w);
      flush();
    });

  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const banner = (await readExact(12)).toString('latin1');
    assert.match(banner, /^RFB 003\.00[38]\n$/, `Unexpected RFB banner: ${JSON.stringify(banner)}`);
    ws.send(Buffer.from('RFB 003.008\n', 'latin1'));
    const nSec = (await readExact(1))[0];
    assert.ok(nSec > 0, 'VNC server offered zero security types (auth failure)');
    const secTypes = Array.from(await readExact(nSec));
    assert.ok(secTypes.includes(1), `Expected VNC security type None(1), got ${JSON.stringify(secTypes)}`);
    ws.send(Buffer.from([1]));
    const secResult = (await readExact(4)).readUInt32BE(0);
    assert.equal(secResult, 0, 'VNC security handshake result != 0');
    ws.send(Buffer.from([1])); // ClientInit shared=1
    const head = await readExact(24);
    const width = head.readUInt16BE(0);
    const height = head.readUInt16BE(2);
    const nameLen = head.readUInt32BE(20);
    const name = (await readExact(nameLen)).toString('utf8');
    assert.ok(width >= 640 && height >= 480, `Unexpected framebuffer dimensions ${width}x${height}`);
    return { banner: banner.trim(), secTypes, width, height, desktopName: name };
  } finally {
    ws.close(1000);
  }
}

async function verifyTtydSession(token) {
  const ws = connectWs('/api/computer/terminal/ws', 'tty');
  const expected = `TTYD_EXEC_${token}_42`;
  let received = '';
  let sawWindowTitle = false;
  ws.on('message', (d) => {
    const s = Buffer.from(d).toString('utf8');
    if (s.startsWith('1')) sawWindowTitle = true;
    if (s.startsWith('0')) received += s.slice(1);
  });
  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    // ttyd 1.7 protocol: first client frame is raw JSON init (no opcode prefix).
    ws.send(JSON.stringify({ AuthToken: '', columns: 100, rows: 30 }));
    await poll(() => received.includes('$') || received.includes('#'), {
      timeoutMs: 10_000,
      intervalMs: 200,
      label: 'ttyd initial shell prompt'
    });
    // $((6*7)) expands only on execution -> output marker never appears in command echo.
    const cmd = `echo TTYD_EXEC_${token}_$((6*7))\n`;
    ws.send(Buffer.concat([Buffer.from('0'), Buffer.from(cmd)]));
    await poll(() => received.includes(expected), {
      timeoutMs: 10_000,
      intervalMs: 200,
      label: 'ttyd command execution output'
    });
    return { sawWindowTitle, executedOutputVerified: true };
  } finally {
    ws.close(1000);
  }
}

// ----------------------------------------------------------------------------- Test runner

const results = [];
const only = ARGS.only;

async function runCheck(suite, name, fn) {
  if (only && !only.has(suite)) return;
  const t0 = Date.now();
  process.stdout.write(`\n▶ [Suite ${suite}] ${name}\n`);
  try {
    const details = await fn();
    const durationMs = Date.now() - t0;
    results.push({ suite, name, ok: true, durationMs, details: details ?? null });
    console.log(`  ✅ PASS (${(durationMs / 1000).toFixed(1)}s)`);
    if (details) console.log('  ' + JSON.stringify(details).slice(0, 900));
  } catch (err) {
    const durationMs = Date.now() - t0;
    results.push({ suite, name, ok: false, durationMs, error: err.message });
    console.error(`  ❌ FAIL (${(durationMs / 1000).toFixed(1)}s): ${err.message}`);
  }
}

const context = {
  runTag: RUN_TAG,
  markerToken: `MAIN_MARK_${RUN_TAG}`,
  sideProof: `SIDE_OK_${RUN_TAG}`,
  markerPath: `/home/user/workspace/e2e_marker_${RUN_TAG}.json`,
  mainHtmlPath: `/home/user/workspace/e2e_shared_app_${RUN_TAG}.html`,
  steerV1Path: `/home/user/workspace/e2e_steer_v1_${RUN_TAG}.html`,
  steerFinalPath: `/home/user/workspace/e2e_steer_final_${RUN_TAG}.html`,
  steerHeadline: `实时插话已生效_${RUN_TAG}`,
  buildLogPath: `/home/user/workspace/e2e_build_log_${RUN_TAG}.txt`,
  sandboxId: null,
  sideSessionId: null,
  steerSessionId: null,
  luckyNumber: String(1000 + Math.floor(Math.random() * 8999)),
  mainTask: null,
  sideTask: null
};

// ============================================================ SUITE 1
await runCheck(1, '公网免登录直达、HTTPS、静态资源与 /api/health', async () => {
  const home = await request('/', { timeoutMs: 20_000 });
  assert.equal(home.status, 200, `GET / status ${home.status}`);
  assert.match(home.headers.get('content-type') || '', /text\/html/);
  const html = await home.text();
  assert.ok(html.includes('id="root"'), 'index.html should mount #root');
  assert.ok(!/<input[^>]+type=["']password["']/i.test(html), 'No login password form allowed');

  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(assets.length >= 3, `Expected bundled JS/CSS assets in index.html, got ${assets.length}`);
  for (const a of assets) {
    const r = await request(a, { timeoutMs: 20_000 });
    assert.equal(r.status, 200, `Asset ${a} returned ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.length > 500, `Asset ${a} unexpectedly tiny (${buf.length} bytes)`);
    await r.body?.cancel().catch(() => {});
  }

  const health = (await json('/api/health')).data;
  assert.equal(health.ok, true);
  assert.equal(health.sandbox.templateId, '1m877plubp9cscbsejcd');
  assert.equal(health.sandbox.templateName, 'manus-lab-desktop-037237');
  assert.ok(health.models?.parent, 'models.parent missing');
  context.sandboxId = health.sandbox.sandboxId;

  // SPA fallback route should also serve HTML without auth redirect
  const spa = await request('/nonexistent-spa-route-check', { timeoutMs: 15_000 });
  assert.equal(spa.status, 200, 'SPA fallback must not redirect to login');

  return {
    baseUrl: BASE_URL,
    assetsLoaded: assets.length,
    healthOk: health.ok,
    sandboxId: health.sandbox.sandboxId,
    sandboxStatus: health.sandbox.status,
    models: health.models
  };
});

await runCheck(1, '共享沙箱就绪状态确认 (POST /api/sandbox/ensure)', async () => {
  const { data } = await json('/api/sandbox/ensure', { method: 'POST', timeoutMs: 120_000 });
  assert.equal(data.sandbox.status, 'ready');
  assert.ok(data.sandbox.sandboxId, 'sandboxId must be non-null when ready');
  assert.equal(data.sandbox.templateId, '1m877plubp9cscbsejcd');
  context.sandboxId = data.sandbox.sandboxId;
  return { sandboxId: data.sandbox.sandboxId, status: data.sandbox.status, desktopReady: data.sandbox.desktopReady, terminalReady: data.sandbox.terminalReady };
});

// ============================================================ SUITE 2
await runCheck(2, '主会话 (main) 在共享沙箱创建动态标记 JSON 与交互式 HTML 并注册产物', async () => {
  const before = await getSession('main');
  if (before.session.runState === 'executing') {
    await poll(async () => (await getSession('main')).session.runState !== 'executing', {
      timeoutMs: 90_000,
      intervalMs: 2_000,
      label: 'main session idle before test'
    });
  }
  const snap = await getSession('main');
  const knownTasks = new Set(snap.tasks.map((t) => t.id));

  const prompt =
    `请在共享云电脑的 /home/user/workspace 下完成两项创建工作（用 update_plan 简单规划）：\n` +
    `1) 在沙箱终端用 hostname 命令获取当前机器主机名，并写入文件 ${context.markerPath}，内容必须是合法 JSON：{"token":"${context.markerToken}","hostname":"<真实hostname>","createdBy":"main"}。\n` +
    `2) 创建单文件交互式 HTML 应用 ${context.mainHtmlPath}：页面内包含文本 ${context.markerToken}、一个 id="clock" 的每秒实时时钟（JavaScript setInterval 更新），以及一个 id="counter-btn" 的点击计数按钮（点击后数字加 1）。\n` +
    `完成后调用 register_artifact 将 ${context.mainHtmlPath} 注册为产物，并做基本验证。`;

  const { data: sent } = await postMessage('main', prompt);
  assert.equal(sent.accepted, true);
  assert.equal(sent.userMessage.channel, 'user');

  const settled = await poll(
    async () => {
      const d = await getSession('main');
      const newTasks = d.tasks.filter((t) => !knownTasks.has(t.id));
      if (!newTasks.length) return null;
      if (newTasks.some((t) => !isTerminal(t.status))) return null;
      const completed = newTasks.filter((t) => t.status === 'completed');
      if (!completed.length) return { failed: newTasks, detail: d };
      return { completed, detail: d };
    },
    { timeoutMs: 300_000, intervalMs: 2_000, label: 'main child task completion' }
  );

  assert.ok(!settled.failed, `Main task failed/cancelled: ${JSON.stringify(settled.failed?.map((t) => ({ status: t.status, error: t.error })))}`);
  const task = settled.completed.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  context.mainTask = task;
  assert.ok(task.planSteps.length > 0, 'Task planSteps should be non-empty');
  assert.ok(task.actions.length >= 2, 'Task should have executed real sandbox tool actions');

  // Marker JSON must contain the exact token and real sandbox hostname
  const markerRaw = (await json(`/api/sandbox/files/content?path=${encodeURIComponent(context.markerPath)}`)).data;
  const marker = JSON.parse(markerRaw.content);
  assert.equal(marker.token, context.markerToken);
  assert.ok(typeof marker.hostname === 'string' && marker.hostname.length > 0);
  context.mainHostname = marker.hostname;

  // Raw HTML preview + CSP sandbox header
  const htmlRes = await request(`/api/sandbox/files/content?path=${encodeURIComponent(context.mainHtmlPath)}&raw=1`);
  assert.equal(htmlRes.status, 200, 'Artifact HTML preview HTTP status');
  assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
  const csp = htmlRes.headers.get('content-security-policy') || '';
  assert.match(csp, /sandbox allow-scripts/, 'HTML preview must be served with sandbox CSP allowing scripts');
  const htmlBody = await htmlRes.text();
  assert.ok(htmlBody.includes(context.markerToken), 'HTML must contain main marker token');
  assert.ok(htmlBody.includes('counter-btn'), 'HTML must contain interactive counter button');

  // Artifact registered & previewUrl works
  const artifacts = (await json(`/api/artifacts?sessionId=main`)).data.artifacts;
  const art = artifacts.find((a) => a.sandboxPath === context.mainHtmlPath);
  assert.ok(art, `Artifact ${context.mainHtmlPath} must be registered in /api/artifacts`);
  const artPreview = await request(art.previewUrl.startsWith('http') ? art.previewUrl.replace(/^https?:\/\/[^/]+/, '') : art.previewUrl);
  assert.equal(artPreview.status, 200, 'Artifact previewUrl fetch status');

  const st = (await json('/api/sandbox/status')).data.sandbox;
  assert.equal(st.sandboxId, context.sandboxId, 'sandboxId changed during main task!');

  const coordMsgs = settled.detail.messages.filter(
    (m) => m.role === 'assistant' && m.channel === 'parent_coordinator' && new Date(m.createdAt) >= new Date(sent.userMessage.createdAt).getTime() - 1000
  );

  return {
    taskId: task.id,
    status: task.status,
    planSteps: task.planSteps.length,
    actions: task.actions.length,
    toolsUsed: [...new Set(task.actions.map((a) => a.toolName))],
    markerHostname: context.mainHostname,
    artifactId: art.id,
    htmlPreviewOk: true,
    coordinatorAckCount: coordMsgs.length,
    sandboxId: st.sandboxId
  };
});

await runCheck(2, '新建旁聊 (side) 跨会话直接读取并修改主会话文件，sandboxId 完全一致', async () => {
  assert.ok(context.mainTask, 'Main task must succeed first');
  const { data: created } = await json('/api/sessions', {
    method: 'POST',
    body: { kind: 'side', title: `E2E 跨会话共享沙箱验证 ${context.runTag}` }
  });
  const sideId = created.session.id;
  context.sideSessionId = sideId;
  assert.equal(created.session.kind, 'side');
  assert.equal(created.session.workspaceSubdir, '/home/user/workspace');

  // Do NOT provide the file content — only the path, requiring real cross-session sandbox read.
  const prompt =
    `我刚才在主会话里让智能体在共享电脑创建了文件 ${context.markerPath}（这里不提供它的内容）。\n` +
    `请你直接在共享电脑里读取该文件：\n` +
    `1) 在回复里明确写出你读到的 token 原值；\n` +
    `2) 用命令获取当前机器的 hostname，并把该 JSON 修改更新为保留原有 token、createdBy 不变，同时包含 "hostname"（当前机器真实 hostname）和新字段 "sideChatProof": "${context.sideProof}"，写回同一路径 ${context.markerPath}。`;

  const before = await getSession(sideId);
  const knownTasks = new Set(before.tasks.map((t) => t.id));
  await postMessage(sideId, prompt);

  const settled = await poll(
    async () => {
      const d = await getSession(sideId);
      const newTasks = d.tasks.filter((t) => !knownTasks.has(t.id));
      if (!newTasks.length || newTasks.some((t) => !isTerminal(t.status))) return null;
      const completed = newTasks.filter((t) => t.status === 'completed');
      return { completed, all: newTasks, detail: d };
    },
    { timeoutMs: 300_000, intervalMs: 2_000, label: 'side chat cross-session task completion' }
  );

  assert.equal(settled.all.every((t) => t.status === 'completed'), true, `Side task status: ${settled.all.map((t) => t.status).join(',')}`);
  const task = settled.completed[0];
  context.sideTask = task;

  // Side chat assistant reply must quote main's secret marker token (never given in side prompt)
  const assistantTexts = settled.detail.messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
  assert.ok(assistantTexts.includes(context.markerToken), 'Side chat reply did not report the exact token created in main session');

  // File on disk now contains sideChatProof AND still main token, and hostname matches main's machine!
  const marker = JSON.parse((await json(`/api/sandbox/files/content?path=${encodeURIComponent(context.markerPath)}`)).data.content);
  assert.equal(marker.token, context.markerToken);
  assert.equal(marker.sideChatProof, context.sideProof);
  assert.equal(marker.createdBy, 'main');
  assert.equal(marker.hostname, context.mainHostname, 'Main and side chat executed on different machines/hostnames!');

  const st = (await json('/api/sandbox/status')).data.sandbox;
  assert.equal(st.sandboxId, context.sandboxId, 'sandboxId changed between main and side chat!');

  return {
    sideSessionId: sideId,
    sideTaskId: task.id,
    sideTaskStatus: task.status,
    tokenRecalledAcrossSessions: true,
    sideChatProofWritten: marker.sideChatProof,
    sharedHostname: marker.hostname,
    sandboxIdMain: context.sandboxId,
    sandboxIdSide: st.sandboxId
  };
});

// ============================================================ SUITE 3
await runCheck(3, '父通道轻量问答与跨会话记忆秒回、不产生多余重任务', async () => {
  // Step 1: ask agent in a side chat to remember a personal fact via natural conversation
  const s1 = (await json('/api/sessions', { method: 'POST', body: { kind: 'side', title: `E2E 记忆写入 ${context.runTag}` } })).data.session;
  const savePrompt = `请记住我的个人幸运数字代号是 ${context.luckyNumber}（只需记住并用一句话确认，不需要执行任何电脑任务）。`;
  const before1 = await getSession(s1.id);
  await postMessage(s1.id, savePrompt);
  const saveRes = await poll(
    async () => {
      const d = await getSession(s1.id);
      const replies = d.messages.filter((m) => m.role === 'assistant' && m.channel === 'parent_coordinator' && !before1.messages.some((b) => b.id === m.id));
      return replies.length ? { replies, detail: d } : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: 'memory save confirmation' }
  );
  await sleep(1500); // allow save_memory utility round to persist

  // Step 2: brand-new side chat asks for the memory; must recall cross-session without child task
  const s2 = (await json('/api/sessions', { method: 'POST', body: { kind: 'side', title: `E2E 记忆跨会话召回 ${context.runTag}` } })).data.session;
  const askPrompt = '我刚才在另一个会话里让你记住的个人幸运数字代号是多少？请直接告诉我数字。';
  const { data: askSent, sentAt } = await postMessage(s2.id, askPrompt);

  const recall = await poll(
    async () => {
      const d = await getSession(s2.id);
      const replies = d.messages.filter((m) => m.role === 'assistant' && m.channel === 'parent_coordinator' && m.content !== '');
      return replies.length ? { reply: replies[0], detail: d, ms: Date.now() - sentAt } : null;
    },
    { timeoutMs: 25_000, intervalMs: 400, label: 'cross-session memory direct reply' }
  );

  assert.ok(recall.reply.content.includes(context.luckyNumber), `Recall reply did not contain ${context.luckyNumber}: ${recall.reply.content}`);
  assert.ok(recall.ms < 15_000, `Memory Q&A took too long (${recall.ms}ms)`);
  assert.equal(recall.detail.tasks.length, 0, `Light memory Q&A must NOT spawn child tasks, got ${recall.detail.tasks.length}`);
  assert.equal(recall.detail.session.runState, 'idle');

  // Also verify direct non-memory chit-chat does not dispatch tasks
  const s3 = (await json('/api/sessions', { method: 'POST', body: { kind: 'side', title: `E2E 轻量闲聊 ${context.runTag}` } })).data.session;
  const { sentAt: chatT0 } = await postMessage(s3.id, '用一句话告诉我 3+4 等于几？');
  const chatRes = await poll(
    async () => {
      const d = await getSession(s3.id);
      const replies = d.messages.filter((m) => m.role === 'assistant' && m.channel === 'parent_coordinator');
      return replies.length ? { reply: replies[0], detail: d, ms: Date.now() - chatT0 } : null;
    },
    { timeoutMs: 25_000, intervalMs: 400, label: 'light chit-chat reply' }
  );
  assert.ok(chatRes.ms < 15_000, `Chit-chat took too long (${chatRes.ms}ms)`);
  assert.equal(chatRes.detail.tasks.length, 0, 'Chit-chat must not create child task runs');

  return {
    savedViaParentTool: saveRes.detail.messages.length > 0,
    luckyNumberRecalledAcrossSessions: context.luckyNumber,
    crossSessionMemoryReplyMs: recall.ms,
    chitChatReplyMs: chatRes.ms,
    childTasksSpawnedForQa: recall.detail.tasks.length + chatRes.detail.tasks.length
  };
});

await runCheck(3, '多步沙箱任务 running 中途连续插话 A（顺便提问）与 B（参数变更）实时协调', async () => {
  const { data: created } = await json('/api/sessions', {
    method: 'POST',
    body: { kind: 'side', title: `E2E 中途插话协调验证 ${context.runTag}` }
  });
  const sid = created.session.id;
  context.steerSessionId = sid;

  const sse = new SseCollector();
  try {
    await poll(() => sse.connected, { timeoutMs: 10_000, intervalMs: 100, label: 'SSE connected event' });

    // Multi-stage build task with real independent sleeps so it stays running ~75s through both interruptions,
    // while keeping total tool calls ~8-10 (well below maxChildIterations=25) so it finishes cleanly.
    const prompt =
      `请在共享沙箱执行一个 4 阶段报告页构建流水线，严格按以下高效步骤执行（全程工具调用控制在 12 次以内，不要在阶段间反复小编辑文件）：\n` +
      `1) 先调用一次 update_plan 建立 4 个阶段的计划。\n` +
      `2) 第 1、2、3、4 阶段必须按顺序分别执行一次独立的 sandbox_bash 命令（共 4 次独立 bash 调用，严禁合并 sleep，也不要在阶段间写 HTML）：\n` +
      `   - 第1次: sleep 10 && echo "stage-1 $(date +%T)" >> ${context.buildLogPath}\n` +
      `   - 第2次: sleep 10 && echo "stage-2 $(date +%T)" >> ${context.buildLogPath}\n` +
      `   - 第3次: sleep 10 && echo "stage-3 $(date +%T)" >> ${context.buildLogPath}\n` +
      `   - 第4次: sleep 10 && echo "stage-4 $(date +%T)" >> ${context.buildLogPath}\n` +
      `3) 4 次 sleep 全部完成后，用一次 sandbox_write_file 生成 HTML 报告页，默认路径 ${context.steerV1Path}，<h1> 主标题先写「初始未调整版本」并汇总构建日志。\n` +
      `4) 最后调用 register_artifact 注册该 HTML 文件，再调用一次 update_plan 把所有步骤标记 completed，然后输出交付总结。\n` +
      `请立即开始第 1 步。`;

    const baseline = await getSession(sid);
    const knownTasks = new Set(baseline.tasks.map((t) => t.id));
    await postMessage(sid, prompt);

    // Wait until child task is confirmed running AND has executed at least one tool action in sandbox.
    const runningInfo = await poll(
      async () => {
        const d = await getSession(sid);
        const t = d.tasks.find((x) => !knownTasks.has(x.id) && x.status === 'running' && x.actions.length >= 1);
        return t ? { task: t, detail: d } : null;
      },
      { timeoutMs: 90_000, intervalMs: 1_000, label: 'child task actively running with actions' }
    );
    const taskId = runningInfo.task.taskId || runningInfo.task.id;

    // Send interruption A (side question) and B (parameter change) consecutively while running.
    const msgBeforeA = new Set(runningInfo.detail.messages.map((m) => m.id));
    const aPrompt = '顺便问一下，水的化学式是什么？请直接一句话回答，不用停下手头的工作。';
    const bPrompt =
      `【需求变更】请调整当前任务的输出参数：最终交付的 HTML 文件不要再用 ${context.steerV1Path} 作为最终成品，改为把最终成品保存为 ${context.steerFinalPath}，并将页面主标题文字改为「${context.steerHeadline}」。` +
      `其余阶段构建与日志记录照常继续完成，最后请用 register_artifact 注册新文件 ${context.steerFinalPath}。`;

    const sentA = await postMessage(sid, aPrompt);
    const sentB = await postMessage(sid, bPrompt);

    // Both POST responses must observe the SAME running task id (server-side proof they arrived mid-run).
    assert.equal(sentA.data.activeTaskId, taskId, `Interruption A not accepted during running task: activeTaskId=${sentA.data.activeTaskId}`);
    assert.equal(sentB.data.activeTaskId, taskId, `Interruption B not accepted during running task: activeTaskId=${sentB.data.activeTaskId}`);

    // Wait for side-question ack (water formula), steer ack from coordinator, and actual steer injection.
    const acks = await poll(
      async () => {
        const d = await getSession(sid);
        const candidates = d.messages.filter(
          (m) => m.role === 'assistant' && m.channel === 'parent_coordinator' && !msgBeforeA.has(m.id)
        );
        const waterReplies = candidates.filter((m) => /H[₂2]O/i.test(m.content) && m.isInterruptionAck);
        const ackA = waterReplies[0];
        // B's steer ack must be a distinct coordinator interruption ack that is not a water answer,
        // or any subsequent interruption ack once steerHistory has recorded a directive.
        const curTask = d.tasks.find((t) => t.id === taskId);
        const steered = curTask && curTask.steerHistory.length > 0;
        const ackB = candidates.find(
          (m) =>
            m.isInterruptionAck &&
            m.id !== ackA?.id &&
            (!/H[₂2]O/i.test(m.content) || steered) &&
            new Date(m.createdAt).getTime() >= (ackA ? new Date(ackA.createdAt).getTime() - 50 : 0)
        );
        return ackA && ackB && steered ? { ackA, ackB, detail: d, curTask } : null;
      },
      { timeoutMs: 60_000, intervalMs: 500, label: 'both interruption coordinator acks + steerHistory injection' }
    );

    // Regression guard: exactly ONE water-formula answer (interruption B must never re-answer A).
    assert.equal(
      acks.detail.messages.filter((m) => m.role === 'assistant' && !msgBeforeA.has(m.id) && /H[₂2]O/i.test(m.content)).length,
      1,
      'Interruption B was wrongly answered with a duplicate water-formula reply instead of steering the task!'
    );

    const ackALatencyMs = new Date(acks.ackA.createdAt).getTime() - sentA.sentAt;
    const ackBLatencyMs = new Date(acks.ackB.createdAt).getTime() - sentB.sentAt;
    assert.ok(ackALatencyMs < 25_000, `Interruption A ack too slow: ${ackALatencyMs}ms`);
    assert.ok(ackBLatencyMs < 25_000, `Interruption B ack too slow: ${ackBLatencyMs}ms`);

    // Immediately after A's ack, child task must still be running (not aborted by side question).
    const afterAck = await getSession(sid);
    const liveTaskAtAck = afterAck.tasks.find((t) => t.id === taskId);
    assert.ok(liveTaskAtAck, 'Original running task disappeared after side question');
    assert.notEqual(liveTaskAtAck.status, 'cancelled', 'Side question A must not cancel child task');
    assert.notEqual(liveTaskAtAck.status, 'failed', 'Side question A must not fail child task');

    // Wait for child completion and verify steer adopted in final artifact.
    const settled = await poll(
      async () => {
        const d = await getSession(sid);
        const newTasks = d.tasks.filter((t) => !knownTasks.has(t.id));
        if (!newTasks.length || newTasks.some((t) => !isTerminal(t.status))) return null;
        const completed = newTasks.filter((t) => t.status === 'completed');
        return { newTasks, completed, detail: d };
      },
      { timeoutMs: 360_000, intervalMs: 2_500, label: 'steered child task completion' }
    );

    assert.ok(settled.completed.length >= 1, `Steered task did not complete: ${settled.newTasks.map((t) => `${t.id}:${t.status}(${t.error})`).join(', ')}`);
    const finalTask = settled.completed.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];

    // Steer directive must have been injected into child loop (steerHistory persisted on task).
    const allSteerTexts = settled.newTasks.flatMap((t) => t.steerHistory || []).join('\n');
    assert.ok(allSteerTexts.includes(context.steerFinalPath) || allSteerTexts.includes('需求变更'), `steerHistory missing steered directive: ${allSteerTexts}`);

    // Final artifact must actually exist at the NEW filename with the NEW headline.
    const finalHtmlRes = await request(`/api/sandbox/files/content?path=${encodeURIComponent(context.steerFinalPath)}&raw=1`);
    assert.equal(finalHtmlRes.status, 200, `Steered final file ${context.steerFinalPath} not found (HTTP ${finalHtmlRes.status})`);
    const finalHtml = await finalHtmlRes.text();
    assert.ok(finalHtml.includes(context.steerHeadline), `Final artifact missing steered headline "${context.steerHeadline}"`);

    // Session runState must converge back to idle.
    await poll(async () => (await getSession(sid)).session.runState === 'idle', {
      timeoutMs: 20_000,
      intervalMs: 500,
      label: 'session runState returns to idle'
    });

    // SSE must have delivered realtime task + message events during the run.
    await poll(() => sse.events.filter((e) => e.ev.type === 'task.updated').length >= 2, {
      timeoutMs: 10_000,
      intervalMs: 200,
      label: 'SSE task.updated events'
    });
    const sseTypes = [...new Set(sse.events.map((e) => e.ev.type))];

    return {
      sessionId: sid,
      taskId,
      sameTaskSurvivedInterruptionA: finalTask.id === taskId,
      finalTaskStatus: finalTask.status,
      ackALatencyMs,
      ackALContent: acks.ackA.content,
      ackBLatencyMs,
      ackBContent: acks.ackB.content,
      steerHistoryCount: finalTask.steerHistory.length,
      steeredFinalPath: context.steerFinalPath,
      steeredHeadlineFound: true,
      sseEventTypes: sseTypes,
      runStateAfter: (await getSession(sid)).session.runState
    };
  } finally {
    sse.close();
  }
});

// ============================================================ SUITE 4
await runCheck(4, 'noVNC 远程桌面 HTTP 200 + WebSocket 握手 + 完整 RFB 会话建立', async () => {
  const page = await request('/api/computer/desktop/desktop.html');
  assert.equal(page.status, 200, `desktop.html HTTP ${page.status}`);
  assert.match(page.headers.get('content-type') || '', /text\/html/);
  const html = await page.text();
  assert.ok(/rfb|RFB/.test(html), 'desktop.html must contain noVNC RFB client code');
  const rfb = await verifyRfbHandshake();
  return { httpStatus: page.status, ...rfb };
});

await runCheck(4, 'ttyd 实时终端 HTTP 200 + WebSocket tty 子协议握手 + 真实 Shell 命令执行', async () => {
  const page = await request('/api/computer/terminal/');
  assert.equal(page.status, 200, `ttyd HTTP ${page.status}`);
  const html = await page.text();
  assert.ok(/ttyd/i.test(html), 'ttyd HTML bundle not served');
  const r = await verifyTtydSession(context.runTag);
  return { httpStatus: page.status, ...r };
});

await runCheck(4, '工作区文件 API（列表/读写/上传）与产物 HTML 在线预览', async () => {
  const relPath = `e2e_api_file_${context.runTag}.txt`;
  const fullPath = `/home/user/workspace/${relPath}`;
  const text = `workspace-api-check-${context.runTag}`;
  await json('/api/sandbox/files/content', { method: 'POST', body: { path: fullPath, content: text } });

  const list = (await json(`/api/sandbox/files?path=${encodeURIComponent('/home/user/workspace')}`)).data;
  assert.equal(list.path, '/home/user/workspace');
  assert.ok(list.entries.some((e) => e.path === fullPath && !e.isDirectory), 'Written file missing from listFiles');

  const read = (await json(`/api/sandbox/files/content?path=${encodeURIComponent(fullPath)}`)).data;
  assert.equal(read.content, text);

  // Multipart upload
  const form = new FormData();
  form.append('dir', '/home/user/workspace');
  form.append('file', new Blob([`uploaded-${context.runTag}`], { type: 'text/plain' }), `e2e_upload_${context.runTag}.txt`);
  const up = await json('/api/sandbox/files/upload', { method: 'POST', form });
  assert.equal(up.data.entry.sizeBytes > 0, true);
  const upRead = (await json(`/api/sandbox/files/content?path=${encodeURIComponent(up.data.path)}`)).data;
  assert.equal(upRead.content, `uploaded-${context.runTag}`);

  // Path traversal rejected
  const bad = await request(`/api/sandbox/files/content?path=${encodeURIComponent('/home/user/workspace/../../etc/passwd')}`);
  assert.ok(bad.status >= 400 && bad.status < 500, `Path traversal should be rejected with 4xx, got ${bad.status}`);

  // Interactive HTML preview iframe URL loads with script execution allowed
  const raw = await request(`/api/sandbox/files/content?path=${encodeURIComponent(context.mainHtmlPath)}&raw=1`);
  assert.equal(raw.status, 200);
  await raw.body?.cancel().catch(() => {});

  return { listed: true, readWriteOk: true, uploadOk: true, traversalStatus: bad.status, htmlPreviewOk: true };
});

await runCheck(4, '截图抓取与帧回放 URL 可访问', async () => {
  const shot = (await json('/api/sandbox/screenshot', { timeoutMs: 45_000 })).data;
  assert.ok(shot.screenshotUrl && shot.capturedAt);
  const img = await request(shot.screenshotUrl);
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type') || '', /image\/png/);
  const png = Buffer.from(await img.arrayBuffer());
  assert.ok(png.length > 5_000, `Screenshot PNG too small (${png.length}B)`);
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');

  const st = (await json('/api/sandbox/status')).data.sandbox;
  assert.equal(st.latestScreenshotUrl, shot.screenshotUrl);

  // Check task action frame screenshot URLs (browser/desktop frames) if produced
  let actionFramesWithShot = 0;
  let actionShotFetchOk = false;
  for (const sid of ['main', context.sideSessionId, context.steerSessionId].filter(Boolean)) {
    const d = await getSession(sid);
    for (const t of d.tasks) {
      for (const a of t.actions || []) {
        if (a.screenshotUrl) {
          actionFramesWithShot++;
          if (!actionShotFetchOk) {
            const r = await request(a.screenshotUrl);
            actionShotFetchOk = r.status === 200;
            await r.body?.cancel().catch(() => {});
          }
        }
      }
    }
  }
  return { screenshotUrl: shot.screenshotUrl, pngBytes: png.length, actionFramesWithShot, actionShotFetchOk };
});

await runCheck(4, '个人长期记忆 (Memory) 与 FTS5 检索/置顶读写、定时任务 (Automations) CRUD 与校验', async () => {
  // Memory CRUD + FTS5 search + pin patch + delete
  const memKey = `memkey${context.runTag}`;
  const mem = (await json('/api/memories', {
    method: 'POST',
    body: { category: 'preference', content: `E2E 临时记忆偏好 ${memKey} 喜欢简洁界面`, pinned: false }
  })).data.memory;
  assert.ok(mem.id);
  assert.equal(mem.pinned, false);

  const search = (await json(`/api/memories?q=${encodeURIComponent(memKey)}`)).data.memories;
  assert.ok(search.some((m) => m.id === mem.id), 'FTS5 search did not find newly created memory');

  const pinned = (await json(`/api/memories/${encodeURIComponent(mem.id)}`, { method: 'PATCH', body: { pinned: true } })).data.memory;
  assert.equal(pinned.pinned, true);

  await json(`/api/memories/${encodeURIComponent(mem.id)}`, { method: 'DELETE' });
  const afterDel = (await json('/api/memories')).data.memories;
  assert.ok(!afterDel.some((m) => m.id === mem.id), 'Deleted memory still present');

  // Automations CRUD (target side session so automation never touches main; safe cron 03:17 AM)
  const auto = (await json('/api/automations', {
    method: 'POST',
    body: {
      name: `E2E临时定时任务-${context.runTag}`,
      cronExpression: '17 3 * * *',
      prompt: 'echo e2e automation health check',
      targetSessionId: context.sideSessionId || 'main',
      enabled: false
    }
  })).data.automation;
  assert.equal(auto.enabled, false);
  assert.equal(auto.cronExpression, '17 3 * * *');

  const upd = (await json(`/api/automations/${encodeURIComponent(auto.id)}`, {
    method: 'PATCH',
    body: { enabled: true, name: `E2E临时定时任务-已更新-${context.runTag}` }
  })).data.automation;
  assert.equal(upd.enabled, true);
  assert.ok(upd.name.includes('已更新'));

  const list = (await json('/api/automations')).data.automations;
  assert.ok(list.some((a) => a.id === auto.id));

  await json(`/api/automations/${encodeURIComponent(auto.id)}`, { method: 'DELETE' });
  const afterAutoDel = (await json('/api/automations')).data.automations;
  assert.ok(!afterAutoDel.some((a) => a.id === auto.id), 'Deleted automation still present');

  // Invalid cron rejected cleanly with 400
  const badCron = await request('/api/automations', {
    method: 'POST',
    body: { name: 'bad-cron', cronExpression: 'not-a-valid-cron', prompt: 'x', enabled: false }
  });
  assert.equal(badCron.status, 400, `Invalid cron should return 400, got ${badCron.status}`);
  await badCron.body?.cancel().catch(() => {});

  // Goals CRUD
  const goal = (await json('/api/goals', { method: 'POST', body: { title: `E2E临时目标-${context.runTag}`, description: 'verify goals API' } })).data.goal;
  const noted = (await json(`/api/goals/${encodeURIComponent(goal.id)}`, { method: 'PATCH', body: { note: 'E2E 进展记录', status: 'completed' } })).data.goal;
  assert.equal(noted.status, 'completed');
  assert.equal(noted.progressNotes.length, 1);
  await json(`/api/goals/${encodeURIComponent(goal.id)}`, { method: 'DELETE' });

  // Skills & global artifacts
  const skills = (await json('/api/skills')).data.skills;
  assert.ok(skills.length >= 50, `Expected >=50 Manus skills, got ${skills.length}`);
  const arts = (await json('/api/artifacts')).data.artifacts;
  assert.ok(arts.some((a) => a.sandboxPath === context.mainHtmlPath), 'Main HTML artifact missing from global /api/artifacts');

  return {
    memoryCrudFtsPinOk: true,
    automationCrudOk: true,
    invalidCronStatus: badCron.status,
    goalCrudOk: true,
    skillsCount: skills.length,
    totalArtifacts: arts.length
  };
});

// ----------------------------------------------------------------------------- Summary

const failed = results.filter((r) => !r.ok);
const summary = {
  baseUrl: BASE_URL,
  runTag: RUN_TAG,
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results
};

if (ARGS.report) {
  fs.writeFileSync(path.resolve(ARGS.report), JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\nReport written to ${path.resolve(ARGS.report)}`);
}

console.log(`\n================ E2E SUMMARY ================`);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  Suite ${r.suite}  ${(r.durationMs / 1000).toFixed(1)}s  ${r.name}${r.error ? ` — ${r.error}` : ''}`);
}
console.log(`TOTAL: ${summary.passed}/${summary.total} passed`);
process.exit(failed.length ? 1 : 0);
