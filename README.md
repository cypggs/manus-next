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

## License

[MIT](./LICENSE)
