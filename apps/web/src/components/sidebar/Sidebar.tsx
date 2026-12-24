import { useState } from 'react';
import {
  Brain,
  Check,
  Clock,
  Layers,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Pencil,
  Pin,
  Plus,
  Sparkles,
  Sun,
  Trash2,
  X
} from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';
import { formatRelativeTime } from '../../lib/format';
import { SessionStatusDot, sessionRunStateLabel } from '../common/StatusDot';
import { SharedComputerCapsule } from './SharedComputerCapsule';

export function Sidebar() {
  const {
    theme,
    toggleTheme,
    setSidebarOpen,
    sseState,
    sessions,
    activeSessionId,
    selectSession,
    createSideChat,
    renameSession,
    deleteSession,
    openPersonalDrawer,
    memories,
    goals,
    automations,
    skills,
    allArtifacts
  } = useWorkspace();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [creatingSide, setCreatingSide] = useState(false);

  const mainSession = sessions.find((s) => s.kind === 'main') ?? sessions[0];
  const sideSessions = sessions.filter((s) => s.id !== mainSession?.id);

  const handleNewSideChat = async () => {
    if (creatingSide) return;
    setCreatingSide(true);
    try {
      await createSideChat();
    } finally {
      setCreatingSide(false);
    }
  };

  const startRename = (id: string, currentTitle: string) => {
    setConfirmDeleteId(null);
    setEditingId(id);
    setEditingTitle(currentTitle);
  };

  const commitRename = async () => {
    if (!editingId) return;
    const id = editingId;
    const nextTitle = editingTitle.trim();
    setEditingId(null);
    if (nextTitle) {
      await renameSession(id, nextTitle);
    }
  };

  return (
    <aside className="flex h-full w-[272px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* Brand header */}
      <div className="flex h-13 shrink-0 items-center justify-between px-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--cta-bg)] text-[13px] font-bold tracking-tight text-[var(--cta-ink)]">
            M
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[14.5px] font-semibold tracking-tight text-[var(--ink-primary)]">
              Manus Next
            </span>
            <span className="rounded border border-[var(--border-subtle)] px-1 py-[2px] font-mono text-[9.5px] font-medium text-[var(--ink-muted)]">
              MIT
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换暖米灰浅色主题' : '切换温润黑曜石深色主题'}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            title="收起侧边栏"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Shared Persistent Computer Heartbeat Capsule */}
      <SharedComputerCapsule />

      {/* Pinned Main Session Card */}
      {mainSession && (
        <div className="px-3 pb-2.5">
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[10.5px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
              主会话 · Main Session
            </span>
            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--accent-brand)]">
              <Sparkles className="h-2.5 w-2.5" />
              长期记忆中枢
            </span>
          </div>

          <button
            type="button"
            onClick={() => selectSession(mainSession.id)}
            className={`group relative w-full rounded-xl border p-2.5 text-left transition ${
              activeSessionId === mainSession.id
                ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[0_1px_3px_rgba(0,0,0,0.12)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/55 hover:border-[var(--border-default)] hover:bg-[var(--bg-surface)]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]">
                  <Pin className="h-3 w-3" />
                </span>
                <span className="truncate text-[13px] font-semibold text-[var(--ink-primary)]">
                  {mainSession.title}
                </span>
              </div>
              <SessionStatusDot state={mainSession.runState} />
            </div>

            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)]">
              <span className="truncate">
                {mainSession.activeTaskTitle ||
                  mainSession.lastMessagePreview ||
                  '持续积累个人上下文与任务记忆'}
              </span>
              {mainSession.runState !== 'idle' && (
                <span className="shrink-0 rounded bg-[var(--accent-steer-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-steer)]">
                  {sessionRunStateLabel(mainSession.runState)}
                </span>
              )}
            </div>
          </button>
        </div>
      )}

      {/* Side-Chats Section */}
      <div className="flex min-h-0 flex-1 flex-col px-3">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[10.5px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
            旁聊 · Side-Chats ({sideSessions.length})
          </span>
          <button
            type="button"
            onClick={() => void handleNewSideChat()}
            disabled={creatingSide}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            <Plus className="h-3 w-3" />
            新建旁聊
          </button>
        </div>

        <div className="thin-scroll flex-1 space-y-1 overflow-y-auto pr-0.5 pb-2">
          {sideSessions.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center">
              <p className="text-[11.5px] leading-relaxed text-[var(--ink-muted)]">
                开启主题隔离的旁聊，不污染主会话记忆，同时共享同一台云电脑。
              </p>
              <button
                type="button"
                onClick={() => void handleNewSideChat()}
                className="mt-2 inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--ink-primary)] transition hover:border-[var(--border-strong)]"
              >
                <Plus className="h-3 w-3" />
                开启新旁聊
              </button>
            </div>
          ) : (
            sideSessions.map((session) => {
              const isActive = activeSessionId === session.id;
              const isEditing = editingId === session.id;
              const isConfirmingDelete = confirmDeleteId === session.id;

              return (
                <div
                  key={session.id}
                  className={`group relative rounded-lg px-2.5 py-2 transition ${
                    isActive
                      ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        autoFocus
                        value={editingTitle}
                        onChange={(e) => setEditingTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitRename();
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                        className="min-w-0 flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[12.5px] text-[var(--ink-primary)] outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void commitRename()}
                        className="rounded p-1 text-[var(--accent-live)] hover:bg-[var(--bg-hover)]"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2">
                      <button
                        type="button"
                        onClick={() => selectSession(session.id)}
                        className="flex min-w-0 flex-1 items-start gap-2 text-left"
                      >
                        <div className="mt-1 shrink-0">
                          {session.runState === 'idle' ? (
                            <MessageSquare className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                          ) : (
                            <SessionStatusDot state={session.runState} />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-[12.5px] font-medium">
                              {session.title}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--ink-muted)]">
                            {session.runState !== 'idle' ? (
                              <span className="truncate font-medium text-[var(--accent-live)]">
                                {sessionRunStateLabel(session.runState)}
                                {session.activeTaskTitle ? ` · ${session.activeTaskTitle}` : ''}
                              </span>
                            ) : (
                              <span className="truncate">
                                {session.lastMessagePreview || formatRelativeTime(session.updatedAt)}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>

                      {/* Inline rename & delete actions */}
                      <div
                        className={`flex shrink-0 items-center gap-0.5 ${
                          isConfirmingDelete
                            ? 'opacity-100'
                            : 'opacity-0 transition group-hover:opacity-100'
                        }`}
                      >
                        {isConfirmingDelete ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                void deleteSession(session.id);
                              }}
                              className="rounded bg-[var(--accent-danger-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-danger)]"
                            >
                              确认删
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => startRename(session.id, session.title)}
                              title="重命名"
                              className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(session.id)}
                              title="删除旁聊"
                              className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)]"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Personal Agent Space Drawer Triggers */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] px-3 py-2.5">
        <div className="mb-1.5 px-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
          个人智能体空间
        </div>
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => openPersonalDrawer('memory')}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <span className="flex items-center gap-2">
              <Brain className="h-3.5 w-3.5 text-[var(--accent-brand)]" />
              记忆库 Memory
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">{memories.length}</span>
          </button>

          <button
            type="button"
            onClick={() => openPersonalDrawer('goals')}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <span className="flex items-center gap-2">
              <Clock className="h-3.5 w-3.5 text-[var(--accent-steer)]" />
              目标与定时任务
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">
              {goals.length + automations.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => openPersonalDrawer('skills')}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <span className="flex items-center gap-2">
              <Layers className="h-3.5 w-3.5 text-[var(--accent-live)]" />
              技能与产物库
            </span>
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">
              {skills.length} · {allArtifacts.length}
            </span>
          </button>
        </div>

        {/* Realtime stream footer */}
        <div className="mt-2.5 flex items-center justify-between border-t border-[var(--border-subtle)] px-1 pt-2 text-[10.5px] text-[var(--ink-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                sseState === 'open'
                  ? 'bg-[var(--accent-live)]'
                  : 'animate-pulse bg-[var(--accent-steer)]'
              }`}
            />
            {sseState === 'open' ? '实时通道在线' : sseState === 'connecting' ? '连接通道…' : '重连通道…'}
          </span>
          <span className="font-mono text-[10px]">免登录工作台</span>
        </div>
      </div>
    </aside>
  );
}
