# Manus Next — System Architecture & Frozen Module Contracts

## 1. Product Vision

**Manus Next** combines:
1. **Manus.im's Computer-Use Execution Excellence**: Autonomous multi-step planning (`todo.md` evolution), shared visual browser over CDP, interactive X11 remote desktop (`noVNC` single-file `desktop.html`), interactive web terminal (`ttyd`), live step replay scrubber, and 54 built-in skills.
2. **Muse.ai's Personal AI Agent Paradigm**:
   - **All sessions share ONE persistent personal E2B Computer Sandbox** (`manus-lab-desktop-037237`, Template ID `1m877plubp9cscbsejcd`, `allowPublicTraffic: false, secure: true`) instead of Manus's disposable 1-session-1-sandbox model.
   - **Main Session (`主会话`) + Side-Chats (`旁聊`)**: Main Session is pinned permanently at the top and accumulates long-term personal context; Side-Chats isolate topic conversations without polluting Main Session while still sharing the exact same underlying computer (`/home/user/workspace`) and Personal Memory store.
   - **Invisible Parent + Child Dual-Model Channel (`无感父子双模型通道`)**:
     - Users interact with **one seamless AI persona** with zero model-picker clutter.
     - **Parent Agent (Coordinator Channel, `deepseek-flash`)** handles every incoming user message immediately (<1s): answers conversational/memory questions directly, dispatches heavy execution `TaskSpec`s to the Child Agent, and **coordinates mid-run user interruptions** (answering side questions without halting the Child, or injecting real-time `STEER` directives into the Child's running tool loop when the user adjusts requirements mid-flight).
     - **Child Agent (Executor Channel, `deepseek-flash` / `deepseek-v4-pro`)** executes autonomous Plan-Act-Verify loops inside the shared E2B Sandbox and streams `TaskPlanStep`, `ToolActionFrame`, screenshots, and `ArtifactRecord`s over SSE.

## 2. Strict Directory Ownership (Conflict-Free Parallel Engineering)

To ensure parallel PRs never collide on shared files:

| Path | Owner | Responsibility |
|---|---|---|
| `packages/shared/**` | Frozen Contract (Stage 1A may enrich `manus-skills-catalog.json`) | Canonical REST, SSE, and domain types (`@manus-next/shared`) |
| `docs/manus-sandbox-practices.md` | Stage 1A (`manus-sandbox-codex-6.3`) | Real Manus sandbox tools (`manus-*`, `lab-*`), 54 skills index, and prompt/UX best practices |
| `apps/server/src/sandbox/**` & `apps/server/test/sandbox/**` | Stage 1B (`manus-next-codex63-sandbox`) | Shared Persistent E2B Sandbox Manager, `e2b-traffic-access-token` server-side HTTP+WS reverse proxy (`/api/computer/desktop/*` -> port 6080, `/api/computer/terminal/*` -> port 7681), workspace file APIs, and Child Agent computer tool implementations |
| `apps/server/src/orchestrator/**` & `apps/server/test/orchestrator/**` | Stage 1C (`manus-next-opus55-orchestrator`) | Invisible Parent/Child Dual-Model Actor Engine, DeepSeek multi-turn `reasoning_content` preservation, mid-run user interruption steering, SQLite (`better-sqlite3`) Main/Side-Chat store, Personal Memory (FTS5), Goals, Cron Automations, and `/api/events` SSE hub |
| `apps/web/**` | Stage 1D (`manus-next-neon-xhigh-frontend`) | Manus.im × Muse.ai zero-auth Web Workbench (Main/Side-Chats, Dual-Channel Stream, Step Cards, Split-Screen Computer Workbench with Scrubber + Live noVNC Takeover + Live ttyd Terminal + File/Artifact Previewer + Memory/Goals/Automations/Skills drawers) |

> **Important**: `apps/server/package.json`, `apps/server/src/config.ts`, `apps/server/src/contracts.ts`, and `apps/server/src/index.ts` are pre-wired in `main`. Do NOT modify them in Stage 1 PRs unless fixing a critical compile blocker.

## 3. DeepSeek Reasoning & Tool-Calling Invariant

When calling `DEEPSEEK_BASE_URL` (`/chat/completions`) with `deepseek-flash` or `deepseek-v4-pro`:
- Assistant responses include `reasoning_content` alongside `content` and `tool_calls`.
- Within any multi-turn tool-execution loop, **always preserve `reasoning_content: msg.reasoning_content ?? ""` on assistant messages containing `tool_calls`** when sending follow-up `role: "tool"` turns, so DeepSeek V4 reasoning validation always succeeds.

## 4. Zero-Secret Open-Source Security Rule

- **NEVER** commit `.env`, API keys (`DEEPSEEK_API_KEY`, `E2B_API_KEY`), or `e2b-traffic-access-token` values into Git, tests, fixtures, or comments.
- Local tests and production runs automatically load `/home/ubuntu/.config/manus-next/secrets.env` via `loadConfig()` in `apps/server/src/config.ts`.
- Browser clients NEVER receive `E2B_API_KEY` or `e2b-traffic-access-token`; all desktop/terminal HTTP & WebSocket traffic flows through `/api/computer/desktop/*` and `/api/computer/terminal/*` on the backend.
