import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Sandbox } from 'e2b';
import type {
  SandboxBrowserActionInput, SandboxBrowserActionResult,
  SandboxDesktopActionInput, SandboxDesktopActionResult
} from '../contracts.js';
import { PublicError, Queue, savePrivate } from './common.js';
import type { Computer } from './lifecycle.js';

// Use the template's Playwright installation against the visible Chromium.
// Pass input as JSON, never interpolate selectors, text or scripts into shell.
const browser = `import json, os
from playwright.sync_api import sync_playwright
data = json.loads(os.environ['ACTION'])
with sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp('http://127.0.0.1:9222', timeout=10000)
    ctx = browser.contexts[0]
    ctx.set_default_timeout(15000)
    page = ctx.pages[-1] if ctx.pages else ctx.new_page()
    page.bring_to_front()
    action = data['action']
    content = ''
    if action == 'navigate':
        page.goto(data['url'], wait_until='domcontentloaded')
    elif action == 'click':
        page.locator(data['selector']).first.click()
    elif action == 'type':
        if data.get('selector'):
            page.locator(data['selector']).first.fill(data['text'])
        else:
            page.keyboard.insert_text(data['text'])
        if data.get('pressEnter'): page.keyboard.press('Enter')
    elif action == 'scroll':
        dy = abs(int(data.get('amount', 600)))
        page.mouse.wheel(0, -dy if data.get('direction')=='up' else dy)
    elif action == 'extract':
        content = page.locator(data.get('selector') or 'body').first.inner_text()
    elif action == 'evaluate':
        result = page.evaluate(data['script'])
        content = result if isinstance(result,str) else json.dumps(result,ensure_ascii=False)
    elif action != 'screenshot':
        raise ValueError()
    page.wait_for_timeout(150)
    print(json.dumps(dict(ok=True, title=page.title(), url=page.url, content=content[:100000])))`;

const desktop = `import os, json, subprocess
data = json.loads(os.environ['ACTION'])
action = data['action']
if action in ['click','double_click','move']:
    command = 'double' if action=='double_click' else action
    subprocess.run(['lab-desktop',command,str(int(data['x'])),str(int(data['y']))],check=True)
elif action in ['type','key']:
    value = data['text'] if action=='type' else data['key']
    subprocess.run(['lab-desktop',action,'--',value],check=True)
elif action!='screenshot':
    raise ValueError()
print(json.dumps(dict(ok=True, detail=action)))`;

export class Actions {
  private readonly queue = new Queue();

  constructor(private computer: Computer, private dataDir: string) {}

  private async frame(box: Sandbox) {
    const name = randomUUID() + '.png';
    const tmp = '/tmp/' + name;
    try {
      await box.commands.run('sleep .1 && scrot -o "$FRAME"', {
        envs: { DISPLAY: ':0', FRAME: tmp }, timeoutMs: 10_000
      });
      const png = Buffer.from(await box.files.read(tmp, { format: 'bytes' }));
      if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) {
        throw new PublicError(502, 'Invalid screenshot');
      }
      const capturedAt = new Date().toISOString();
      await savePrivate(path.join(this.dataDir, 'screenshots', name), png);
      const screenshotUrl = '/api/sandbox/screenshots/' + name;
      this.computer.update({ latestScreenshotUrl: screenshotUrl });
      return { screenshotUrl, capturedAt };
    } finally {
      await box.files.remove(tmp).catch(() => {});
    }
  }

  capture() {
    return this.queue.run(() => this.computer.use(box => this.frame(box)));
  }

  // Keep each gesture and its frame together across concurrent sessions.
  perform(input: SandboxBrowserActionInput, kind: 'browser'): Promise<SandboxBrowserActionResult>;
  perform(input: SandboxDesktopActionInput, kind: 'desktop'): Promise<SandboxDesktopActionResult>;
  perform(input: SandboxBrowserActionInput | SandboxDesktopActionInput, kind: 'browser' | 'desktop') {
    return this.queue.run(() => this.computer.use(async box => {
      const script = kind === 'browser' ? browser : desktop;
      let result: SandboxBrowserActionResult & SandboxDesktopActionResult;
      try {
        const { stdout } = await box.commands.run("python3 -I - <<'PY'\n" + script + '\nPY', {
          envs: { DISPLAY: ':0', ACTION: JSON.stringify(input) }, timeoutMs: 35_000
        });
        const { title, url, content, detail } = JSON.parse(stdout);
        result = { ok: true, title, url, content, detail };
      } catch {
        result = { ok: false, error: kind === 'browser' ? 'Browser action failed' : 'Desktop action failed' };
      }
      result.screenshotUrl = (await this.frame(box)).screenshotUrl;
      return result;
    })).catch(() => ({ ok: false, error: 'Computer or screenshot unavailable', screenshotUrl: null }));
  }
}
