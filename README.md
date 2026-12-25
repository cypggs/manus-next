# Manus Next

**Open-Source AI Personal Agent Platform** — fusing **Manus.im**'s autonomous computer-use execution workbench with **Muse.ai**'s persistent shared computer, Main Session + Side-Chats, and an invisible **Parent/Child Dual-Model Agent Channel**.

Released under the **MIT License**. Zero login wall, zero paywall, self-hostable in minutes.

## Highlights

- **One Persistent Shared Computer Across All Sessions**: Unlike traditional one-session-one-sandbox agents, your **Main Session (`主会话`)** and every **Side-Chat (`旁聊`)** share a single persistent E2B Linux desktop computer (`/home/user/workspace`, live Chromium browser, X11 window manager, Python/Node/Office/FFmpeg toolchain, and 54 built-in skills).
- **Invisible Parent + Child Dual-Model Architecture**:
  - **Parent Coordinator (`deepseek-flash`)**: Instant conversational response, personal memory recall, and **live mid-run interruption handling** — talk to your agent *while* it works to ask side questions or steer its running task in real time without losing state.
  - **Child Executor (`deepseek-flash` / `deepseek-v4-pro`)**: Manus-style `todo.md` step planning + multi-tool execution loop (Bash, Files, Visual CDP Browser, X11 Desktop, Artifacts).
- **Split-Screen "Computer" Workbench**:
  - Step-by-step live follow & historical timeline scrubber
  - One-click **Interactive Remote Desktop** (`noVNC` single-file `desktop.html` over server-authenticated WebSocket proxy)
  - Live **Interactive Web Terminal** (`ttyd` over WebSocket proxy)
  - Live **Workspace File Explorer & Artifact Viewer** (HTML sandbox preview, Markdown, code, images, downloads)
- **AI Personal Agent Memory & Routines**: SQLite FTS5 long-term personal memory, persistent Goals, and scheduled Cron Automations.

## Quick Start

```bash
cp .env.example .env
# Edit .env with your DEEPSEEK_API_KEY and E2B_API_KEY

npm install
npm run build
npm start
```

Open `http://localhost:3900` — no account setup required.

## Shared computer sleep

After 10 minutes without activity (`SANDBOX_IDLE_TIMEOUT_MS=600000`), the server syncs the workspace mirror and pauses the E2B computer with its memory and disk intact. A message in any session, an automation or an explicit computer action resumes the saved instance. Parent replies can stream while it wakes. Open desktop and terminal WebSockets and running commands keep the computer active until they finish.

Keep the E2B lease (`SANDBOX_TIMEOUT_MS`, default one hour) longer than the idle window to allow time for the final backup. New instances also pause on E2B lease expiry. Existing instances retain their creation policy. Startup and status requests never reconnect on their own.

## Live End-to-End Verification

`scripts/verify-e2e.mjs` runs a zero-mock acceptance matrix against a running instance (real DeepSeek models + real shared E2B sandbox):

```bash
# Against public production (default https://manus.cypggs.com)
npm run verify:e2e -- --report ./e2e-report.json

# Against a local deployment
BASE_URL=http://127.0.0.1:3900 npm run verify:e2e
```

It covers public no-login health & static assets, cross-session sandbox consistency (`main` creates → `side` reads/modifies the same files with identical `sandboxId`), parent direct memory/chit-chat replies with zero child tasks, consecutive mid-run interruptions (side question + real-time parameter steer adopted in the final artifact), noVNC RFB handshake, ttyd `tty` WebSocket shell execution, workspace file/upload APIs, HTML artifact preview CSP, screenshot frames, Memory FTS5/pin CRUD, Goals, and Cron Automations validation. It never reads or prints local API keys.

## License

[MIT](./LICENSE)
