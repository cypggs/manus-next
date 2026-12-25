import type { Sandbox } from 'e2b';

// The private template ships the noVNC ES modules, but some builds omit
// desktop.html. Bundle in the guest with its installed tsx/esbuild, offline.
const desktop = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Desktop</title>
<style>html,body,#screen{height:100%;margin:0;background:#202020;color:white}</style>
<div id="screen"></div>
<script type="module">
import RFB from './core/rfb.js';
const screen = document.getElementById('screen');
const url = new URL('websockify', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const rfb = new RFB(screen, url.href);
rfb.scaleViewport = true;
rfb.addEventListener('connect', () => document.body.dataset.connected = 'true');
rfb.addEventListener('disconnect', () => {
  document.body.dataset.connected = 'false';
  screen.textContent = 'Desktop disconnected. Reload to reconnect.';
});
</script>`;

const start = `set -euo pipefail
mkdir -p /home/user/workspace
cd /usr/share/novnc
if ! test -s desktop.html; then
  node <<'BUNDLE' | sudo -n install -m 0644 /dev/stdin desktop.html
const html = ${JSON.stringify(desktop)};
const result = html.replace(/<script type="module">([\\s\\S]*)<\\/script>/, (tag, source) => {
  let esbuild;
  try {
    esbuild = require(require.resolve('esbuild', {paths: ['/usr/local/lib/node_modules/tsx']}));
  } catch {
    return tag; // The same relative imports also work without the bundler.
  }
  const js = esbuild.buildSync({
    stdin: {contents: source, resolveDir: process.cwd()}, write: false,
    bundle: true, minify: true, platform: 'browser', format: 'esm'
  }).outputFiles[0].text;
  return '<script type="module">' + js + '</script>';
});
process.stdout.write(result);
BUNDLE
fi
test -s desktop.html
healthy() {
  curl -fsS --max-time 2 http://127.0.0.1:6080/desktop.html >/dev/null &&
  curl -fsS --max-time 2 http://127.0.0.1:7681/ >/dev/null &&
  curl -fsS --max-time 2 http://127.0.0.1:9222/json/version >/dev/null &&
  (echo > /dev/tcp/127.0.0.1/5900)
}
if [ "$RESTART" = yes ]; then
  lab-services restart browser vnc desktop terminal
else
  healthy && exit 0
  lab-services start vnc desktop terminal || true
  curl -fsS --max-time 2 http://127.0.0.1:9222/json/version >/dev/null || lab-services start browser || true
fi
for attempt in {1..20}; do
  healthy && exit 0
  sleep .5
done
exit 1`;

export async function bootstrap(sandbox: Sandbox, restart: boolean) {
  await sandbox.commands.run(start, {
    timeoutMs: 90_000, shell: ['/bin/bash', '-c'], envs: { RESTART: restart ? 'yes' : 'no' }
  });
}
