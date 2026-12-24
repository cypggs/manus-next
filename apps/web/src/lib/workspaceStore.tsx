import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  DEFAULT_MANUS_SKILLS,
  type ArtifactRecord,
  type AutomationRecord,
  type ChatMessage,
  type GoalRecord,
  type MemoryRecord,
  type RealtimeEvent,
  type SessionSummary,
  type SharedSandboxInfo,
  type SkillSummary,
  type TaskRunRecord,
  type ToolActionFrame
} from '@manus-next/shared';
import { api } from './api';
import { createRealtimeStream, type SseConnectionState } from './sse';

export type ThemeMode = 'dark' | 'light';
export type ComputerTab = 'screen' | 'desktop' | 'terminal' | 'files';
export type PersonalDrawerTab = 'memory' | 'goals' | 'skills';

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone?: 'neutral' | 'success' | 'warning' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}

const DEFAULT_SANDBOX_INFO: SharedSandboxInfo = {
  status: 'uninitialized',
  sandboxId: null,
  templateId: '1m877plubp9cscbsejcd',
  templateName: 'manus-lab-desktop-037237',
  workspaceRoot: '/home/user/workspace',
  desktopReady: false,
  terminalReady: false,
  browserCdpReady: false,
  desktopEmbedUrl: '/api/computer/desktop/desktop.html',
  terminalEmbedUrl: '/api/computer/terminal/'
};

const DEFAULT_MAIN_SESSION: SessionSummary = {
  id: 'main',
  kind: 'main',
  title: '主会话 · Personal Agent',
  pinned: true,
  runState: 'idle',
  workspaceSubdir: '/home/user/workspace',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
};

function sortSessions(list: SessionSummary[]): SessionSummary[] {
  return [...list].sort((a, b) => {
    if (a.kind === 'main' && b.kind !== 'main') return -1;
    if (b.kind === 'main' && a.kind !== 'main') return 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0');
  });
}

function mergeTaskActions(
  existingActions: ToolActionFrame[],
  incomingActions: ToolActionFrame[]
): ToolActionFrame[] {
  const byId = new Map<string, ToolActionFrame>();
  for (const a of existingActions) {
    byId.set(a.id, a);
  }
  for (const a of incomingActions) {
    const prev = byId.get(a.id);
    byId.set(a.id, prev ? { ...prev, ...a, screenshotUrl: a.screenshotUrl ?? prev.screenshotUrl } : a);
  }
  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(a.startedAt || '0') - Date.parse(b.startedAt || '0')
  );
}

interface WorkspaceContextValue {
  /* Theme & Layout */
  theme: ThemeMode;
  toggleTheme: () => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  computerOpen: boolean;
  setComputerOpen: (open: boolean) => void;
  computerFullscreen: boolean;
  setComputerFullscreen: (fs: boolean) => void;
  computerTab: ComputerTab;
  setComputerTab: (tab: ComputerTab) => void;
  mobilePane: 'chat' | 'computer';
  setMobilePane: (pane: 'chat' | 'computer') => void;

  /* Connection & Sandbox */
  sseState: SseConnectionState;
  sandbox: SharedSandboxInfo;
  sandboxBusy: boolean;
  ensureSandbox: () => Promise<void>;
  restartSandboxServices: () => Promise<void>;
  refreshSandboxScreenshot: () => Promise<string | null>;

  /* Sessions & Active Conversation */
  sessions: SessionSummary[];
  activeSessionId: string;
  activeSession: SessionSummary;
  activeMessages: ChatMessage[];
  activeTasks: TaskRunRecord[];
  activeArtifacts: ArtifactRecord[];
  activeActionFrames: ToolActionFrame[];
  sessionLoading: boolean;
  sendingMessage: boolean;
  selectSession: (sessionId: string) => void;
  createSideChat: (title?: string) => Promise<SessionSummary | null>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  sendMessage: (
    content: string,
    options?: { proMode?: boolean; attachmentPaths?: string[] }
  ) => Promise<boolean>;
  stopActiveTask: () => Promise<void>;

  /* Computer Scrubber & File Sync */
  computerLiveFollow: boolean;
  setComputerLiveFollow: (live: boolean) => void;
  selectedActionId: string | null;
  selectActionFrame: (action: ToolActionFrame) => void;
  selectActionIndex: (index: number) => void;
  selectedFilePath: string | null;
  setSelectedFilePath: (path: string | null) => void;
  openFileInComputer: (filePath: string) => void;
  filesRefreshNonce: number;
  bumpFilesRefresh: () => void;

  /* Composer Prefill */
  composerDraft: string;
  setComposerDraft: (text: string) => void;
  composerFocusNonce: number;
  prefillComposer: (text: string) => void;

  /* Personal Space Hub */
  personalDrawerTab: PersonalDrawerTab | null;
  openPersonalDrawer: (tab: PersonalDrawerTab) => void;
  closePersonalDrawer: () => void;
  memories: MemoryRecord[];
  goals: GoalRecord[];
  automations: AutomationRecord[];
  skills: SkillSummary[];
  allArtifacts: ArtifactRecord[];
  refreshPersonalData: (tab?: PersonalDrawerTab) => Promise<void>;
  createMemory: (payload: {
    category: MemoryRecord['category'];
    content: string;
    pinned?: boolean;
  }) => Promise<void>;
  toggleMemoryPin: (memory: MemoryRecord) => Promise<void>;
  deleteMemory: (id: string) => Promise<void>;
  createGoal: (payload: { title: string; description?: string }) => Promise<void>;
  updateGoal: (
    id: string,
    payload: { title?: string; status?: 'active' | 'completed'; note?: string }
  ) => Promise<void>;
  deleteGoal: (id: string) => Promise<void>;
  createAutomation: (payload: {
    name: string;
    cronExpression: string;
    prompt: string;
    targetSessionId?: string;
  }) => Promise<void>;
  updateAutomation: (
    id: string,
    payload: { enabled?: boolean; name?: string; cronExpression?: string; prompt?: string }
  ) => Promise<void>;
  deleteAutomation: (id: string) => Promise<void>;

  /* Toasts */
  toasts: ToastItem[];
  pushToast: (toast: Omit<ToastItem, 'id'>) => void;
  dismissToast: (id: string) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem('manus-next-theme');
      return saved === 'light' || saved === 'dark' ? saved : 'dark';
    } catch {
      return 'dark';
    }
  });

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1120 : true
  );
  const [computerOpen, setComputerOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 960 : true
  );
  const [computerFullscreen, setComputerFullscreen] = useState(false);
  const [computerTab, setComputerTab] = useState<ComputerTab>('screen');
  const [mobilePane, setMobilePane] = useState<'chat' | 'computer'>('chat');

  const [sseState, setSseState] = useState<SseConnectionState>('connecting');
  const [sandbox, setSandbox] = useState<SharedSandboxInfo>(DEFAULT_SANDBOX_INFO);
  const [sandboxBusy, setSandboxBusy] = useState(false);

  const [sessions, setSessions] = useState<SessionSummary[]>([DEFAULT_MAIN_SESSION]);
  const [activeSessionId, setActiveSessionId] = useState<string>('main');
  const [messagesBySession, setMessagesBySession] = useState<Record<string, ChatMessage[]>>({});
  const [tasksBySession, setTasksBySession] = useState<Record<string, TaskRunRecord[]>>({});
  const [artifactsBySession, setArtifactsBySession] = useState<Record<string, ArtifactRecord[]>>(
    {}
  );
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sendingMessage, setSendingMessage] = useState(false);

  const [computerLiveFollow, setComputerLiveFollow] = useState(true);
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [filesRefreshNonce, setFilesRefreshNonce] = useState(0);

  const [composerDraft, setComposerDraft] = useState('');
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);

  const [personalDrawerTab, setPersonalDrawerTab] = useState<PersonalDrawerTab | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [goals, setGoals] = useState<GoalRecord[]>([]);
  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>(DEFAULT_MANUS_SKILLS);
  const [allArtifacts, setAllArtifacts] = useState<ArtifactRecord[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const liveFollowRef = useRef(computerLiveFollow);
  liveFollowRef.current = computerLiveFollow;

  const finalizedMessageIdsRef = useRef<Set<string>>(new Set());

  /* Sync theme to DOM */
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('manus-next-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback((toast: Omit<ToastItem, 'id'>) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const bumpFilesRefresh = useCallback(() => {
    setFilesRefreshNonce((n) => n + 1);
  }, []);

  const openFileInComputer = useCallback((filePath: string) => {
    setSelectedFilePath(filePath);
    setComputerTab('files');
    setComputerOpen(true);
    setMobilePane('computer');
    setPersonalDrawerTab(null);
  }, []);

  /* Load detail for a specific session */
  const loadSessionDetail = useCallback(async (sessionId: string, silent = false) => {
    if (!silent) setSessionLoading(true);
    try {
      const detail = await api.getSessionDetail(sessionId);
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === detail.session.id);
        const next = exists
          ? prev.map((s) => (s.id === detail.session.id ? detail.session : s))
          : [...prev, detail.session];
        return sortSessions(next);
      });
      setMessagesBySession((prev) => ({
        ...prev,
        [sessionId]: detail.messages ?? []
      }));
      setTasksBySession((prev) => ({
        ...prev,
        [sessionId]: detail.tasks ?? []
      }));
      setArtifactsBySession((prev) => ({
        ...prev,
        [sessionId]: detail.artifacts ?? []
      }));
      if (detail.messages) {
        for (const m of detail.messages) {
          finalizedMessageIdsRef.current.add(m.id);
        }
      }
    } catch {
      // Gracefully keep cached / empty state when backend is still booting or in stub mode
      setMessagesBySession((prev) => (prev[sessionId] ? prev : { ...prev, [sessionId]: [] }));
      setTasksBySession((prev) => (prev[sessionId] ? prev : { ...prev, [sessionId]: [] }));
      setArtifactsBySession((prev) => (prev[sessionId] ? prev : { ...prev, [sessionId]: [] }));
    } finally {
      if (!silent) setSessionLoading(false);
    }
  }, []);

  const refreshPersonalData = useCallback(async (tab?: PersonalDrawerTab) => {
    const loaders: Array<Promise<void>> = [];

    if (!tab || tab === 'memory') {
      loaders.push(
        api
          .listMemories()
          .then((res) => setMemories(res.memories ?? []))
          .catch(() => undefined)
      );
    }
    if (!tab || tab === 'goals') {
      loaders.push(
        api
          .listGoals()
          .then((res) => setGoals(res.goals ?? []))
          .catch(() => undefined),
        api
          .listAutomations()
          .then((res) => setAutomations(res.automations ?? []))
          .catch(() => undefined)
      );
    }
    if (!tab || tab === 'skills') {
      loaders.push(
        api
          .listSkills()
          .then((res) => {
            if (Array.isArray(res.skills) && res.skills.length > 0) {
              setSkills(res.skills);
            }
          })
          .catch(() => undefined),
        api
          .listArtifacts()
          .then((res) => setAllArtifacts(res.artifacts ?? []))
          .catch(() => undefined)
      );
    }
    await Promise.all(loaders);
  }, []);

  /* Initial bootstrap */
  const bootstrapAll = useCallback(async () => {
    try {
      const [healthRes, sessionsRes] = await Promise.allSettled([
        api.getHealth(),
        api.listSessions()
      ]);

      if (healthRes.status === 'fulfilled' && healthRes.value.sandbox) {
        setSandbox(healthRes.value.sandbox);
      } else {
        api
          .getSandboxStatus()
          .then((r) => setSandbox(r.sandbox))
          .catch(() => undefined);
      }

      if (sessionsRes.status === 'fulfilled' && sessionsRes.value.sessions?.length > 0) {
        const sorted = sortSessions(sessionsRes.value.sessions);
        setSessions(sorted);
        const targetId = sorted.some((s) => s.id === activeSessionIdRef.current)
          ? activeSessionIdRef.current
          : sorted[0].id;
        setActiveSessionId(targetId);
        await loadSessionDetail(targetId, true);
      } else {
        await loadSessionDetail(activeSessionIdRef.current, true);
      }
    } catch {
      // keep safe defaults
    }
    void refreshPersonalData();
  }, [loadSessionDetail, refreshPersonalData]);

  useEffect(() => {
    void bootstrapAll();
  }, [bootstrapAll]);

  /* SSE Realtime Event Handler */
  const handleRealtimeEvent = useCallback(
    (event: RealtimeEvent) => {
      switch (event.type) {
        case 'connected':
        case 'sandbox.status': {
          setSandbox(event.sandbox);
          break;
        }

        case 'session.updated': {
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === event.session.id);
            const next = exists
              ? prev.map((s) => (s.id === event.session.id ? event.session : s))
              : [...prev, event.session];
            return sortSessions(next);
          });
          break;
        }

        case 'message.created': {
          const msg = event.message;
          finalizedMessageIdsRef.current.add(msg.id);
          setMessagesBySession((prev) => {
            const existing = prev[msg.sessionId] ?? [];
            const idx = existing.findIndex((m) => m.id === msg.id);
            if (idx >= 0) {
              const copy = [...existing];
              copy[idx] = msg;
              return { ...prev, [msg.sessionId]: copy };
            }
            // Deduplicate optimistic user message when server confirms
            const withoutOptimistic =
              msg.role === 'user'
                ? existing.filter(
                    (m) => !(m.id.startsWith('optimistic-') && m.content.trim() === msg.content.trim())
                  )
                : existing;
            return { ...prev, [msg.sessionId]: [...withoutOptimistic, msg] };
          });
          break;
        }

        case 'message.delta': {
          const { sessionId, messageId, channel, delta } = event;
          if (!delta) break;
          setMessagesBySession((prev) => {
            const existing = prev[sessionId] ?? [];
            const idx = existing.findIndex((m) => m.id === messageId);
            if (idx >= 0) {
              if (finalizedMessageIdsRef.current.has(messageId)) {
                return prev;
              }
              const copy = [...existing];
              copy[idx] = {
                ...copy[idx],
                content: copy[idx].content + delta
              };
              return { ...prev, [sessionId]: copy };
            }
            const streamingMsg: ChatMessage = {
              id: messageId,
              sessionId,
              role: 'assistant',
              channel,
              content: delta,
              createdAt: new Date().toISOString()
            };
            return { ...prev, [sessionId]: [...existing, streamingMsg] };
          });
          break;
        }

        case 'task.updated': {
          const incomingTask = event.task;
          setTasksBySession((prev) => {
            const list = prev[incomingTask.sessionId] ?? [];
            const idx = list.findIndex((t) => t.id === incomingTask.id);
            let nextList: TaskRunRecord[];
            if (idx >= 0) {
              const mergedTask: TaskRunRecord = {
                ...incomingTask,
                actions: mergeTaskActions(list[idx].actions ?? [], incomingTask.actions ?? [])
              };
              nextList = [...list];
              nextList[idx] = mergedTask;
            } else {
              nextList = [...list, incomingTask];
            }
            return { ...prev, [incomingTask.sessionId]: nextList };
          });

          if (
            incomingTask.sessionId === activeSessionIdRef.current &&
            liveFollowRef.current &&
            incomingTask.actions?.length > 0
          ) {
            const latestAction = incomingTask.actions[incomingTask.actions.length - 1];
            setSelectedActionId(latestAction.id);
          }
          break;
        }

        case 'action.updated': {
          const action = event.action;
          setTasksBySession((prev) => {
            const list = prev[action.sessionId] ?? [];
            const idx = list.findIndex((t) => t.id === action.taskRunId);
            if (idx >= 0) {
              const target = list[idx];
              const mergedActions = mergeTaskActions(target.actions ?? [], [action]);
              const nextList = [...list];
              nextList[idx] = { ...target, actions: mergedActions };
              return { ...prev, [action.sessionId]: nextList };
            }
            const placeholderTask: TaskRunRecord = {
              id: action.taskRunId,
              sessionId: action.sessionId,
              goal: action.label || '正在执行任务',
              status: 'running',
              planSteps: [],
              actions: [action],
              steerHistory: [],
              startedAt: action.startedAt
            };
            return { ...prev, [action.sessionId]: [...list, placeholderTask] };
          });

          if (action.sessionId === activeSessionIdRef.current && liveFollowRef.current) {
            setSelectedActionId(action.id);
          }
          if (action.category === 'file' && action.status === 'completed') {
            setFilesRefreshNonce((n) => n + 1);
          }
          break;
        }

        case 'artifact.created': {
          const artifact = event.artifact;
          setAllArtifacts((prev) => {
            const filtered = prev.filter((a) => a.id !== artifact.id);
            return [artifact, ...filtered];
          });
          setArtifactsBySession((prev) => {
            const existing = prev[artifact.sessionId] ?? [];
            const filtered = existing.filter((a) => a.id !== artifact.id);
            return { ...prev, [artifact.sessionId]: [artifact, ...filtered] };
          });
          setFilesRefreshNonce((n) => n + 1);
          pushToast({
            title: `新产物已生成 · ${artifact.title}`,
            description: artifact.sandboxPath,
            tone: 'success',
            actionLabel: '立即预览',
            onAction: () => openFileInComputer(artifact.sandboxPath)
          });
          break;
        }

        case 'memory.updated': {
          const mem = event.memory;
          setMemories((prev) => {
            const exists = prev.some((m) => m.id === mem.id);
            return exists ? prev.map((m) => (m.id === mem.id ? mem : m)) : [mem, ...prev];
          });
          break;
        }
      }
    },
    [openFileInComputer, pushToast]
  );

  useEffect(() => {
    return createRealtimeStream({
      url: '/api/events',
      onEvent: handleRealtimeEvent,
      onStateChange: setSseState,
      onReconnected: () => {
        void bootstrapAll();
      }
    });
  }, [bootstrapAll, handleRealtimeEvent]);

  /* Derived active session slices */
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? DEFAULT_MAIN_SESSION,
    [sessions, activeSessionId]
  );

  const activeMessages = useMemo(
    () => messagesBySession[activeSession.id] ?? [],
    [messagesBySession, activeSession.id]
  );

  const activeTasks = useMemo(
    () => tasksBySession[activeSession.id] ?? [],
    [tasksBySession, activeSession.id]
  );

  const activeArtifacts = useMemo(
    () => artifactsBySession[activeSession.id] ?? [],
    [artifactsBySession, activeSession.id]
  );

  const activeActionFrames = useMemo(() => {
    const frames: ToolActionFrame[] = [];
    for (const task of activeTasks) {
      if (Array.isArray(task.actions)) {
        frames.push(...task.actions);
      }
    }
    return frames.sort(
      (a, b) => Date.parse(a.startedAt || '0') - Date.parse(b.startedAt || '0')
    );
  }, [activeTasks]);

  /* Keep selectedActionId synchronized when switching sessions or live following */
  useEffect(() => {
    if (activeActionFrames.length === 0) {
      setSelectedActionId(null);
      return;
    }
    if (computerLiveFollow) {
      setSelectedActionId(activeActionFrames[activeActionFrames.length - 1].id);
    } else if (
      selectedActionId &&
      !activeActionFrames.some((f) => f.id === selectedActionId)
    ) {
      setSelectedActionId(activeActionFrames[activeActionFrames.length - 1].id);
    }
  }, [activeActionFrames, computerLiveFollow, selectedActionId]);

  /* Session Actions */
  const selectSession = useCallback(
    (sessionId: string) => {
      setActiveSessionId(sessionId);
      setComputerLiveFollow(true);
      setSelectedActionId(null);
      setMobilePane('chat');
      void loadSessionDetail(sessionId);
    },
    [loadSessionDetail]
  );

  const createSideChat = useCallback(
    async (title?: string) => {
      try {
        const res = await api.createSession({ title, kind: 'side' });
        setSessions((prev) => sortSessions([...prev.filter((s) => s.id !== res.session.id), res.session]));
        setActiveSessionId(res.session.id);
        setMessagesBySession((prev) => ({ ...prev, [res.session.id]: [] }));
        setTasksBySession((prev) => ({ ...prev, [res.session.id]: [] }));
        setArtifactsBySession((prev) => ({ ...prev, [res.session.id]: [] }));
        setComputerLiveFollow(true);
        setSelectedActionId(null);
        setMobilePane('chat');
        return res.session;
      } catch (err) {
        pushToast({
          title: '创建旁聊失败',
          description: err instanceof Error ? err.message : '请确认后端服务已启动',
          tone: 'danger'
        });
        return null;
      }
    },
    [pushToast]
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      try {
        const res = await api.renameSession(sessionId, trimmed);
        setSessions((prev) =>
          sortSessions(prev.map((s) => (s.id === sessionId ? res.session : s)))
        );
      } catch (err) {
        pushToast({
          title: '重命名失败',
          description: err instanceof Error ? err.message : '请求异常',
          tone: 'danger'
        });
      }
    },
    [pushToast]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      if (sessionId === 'main') return;
      try {
        await api.deleteSession(sessionId);
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        if (activeSessionIdRef.current === sessionId) {
          setActiveSessionId('main');
          void loadSessionDetail('main');
        }
        pushToast({ title: '旁聊已删除', tone: 'neutral' });
      } catch (err) {
        pushToast({
          title: '删除旁聊失败',
          description: err instanceof Error ? err.message : '请求异常',
          tone: 'danger'
        });
      }
    },
    [loadSessionDetail, pushToast]
  );

  const sendMessage = useCallback(
    async (content: string, options?: { proMode?: boolean; attachmentPaths?: string[] }) => {
      const trimmed = content.trim();
      if (!trimmed && (!options?.attachmentPaths || options.attachmentPaths.length === 0)) {
        return false;
      }
      const targetSessionId = activeSessionIdRef.current;
      const optimisticId = `optimistic-${Date.now()}`;
      const optimisticMsg: ChatMessage = {
        id: optimisticId,
        sessionId: targetSessionId,
        role: 'user',
        channel: 'user',
        content: trimmed || `已上传 ${options?.attachmentPaths?.length ?? 0} 个文件至工作区`,
        attachments: options?.attachmentPaths?.map((p, idx) => ({
          id: `att-${idx}-${Date.now()}`,
          name: p.split('/').pop() || p,
          mimeType: 'application/octet-stream',
          sizeBytes: 0,
          sandboxPath: p,
          downloadUrl: api.getRawFileUrl(p)
        })),
        createdAt: new Date().toISOString()
      };

      setMessagesBySession((prev) => ({
        ...prev,
        [targetSessionId]: [...(prev[targetSessionId] ?? []), optimisticMsg]
      }));

      setSendingMessage(true);
      try {
        const res = await api.sendMessage(targetSessionId, {
          content: optimisticMsg.content,
          proMode: options?.proMode,
          attachmentPaths: options?.attachmentPaths
        });
        if (res.userMessage) {
          finalizedMessageIdsRef.current.add(res.userMessage.id);
          setMessagesBySession((prev) => {
            const list = prev[targetSessionId] ?? [];
            const withoutOpt = list.filter((m) => m.id !== optimisticId && m.id !== res.userMessage.id);
            return { ...prev, [targetSessionId]: [...withoutOpt, res.userMessage] };
          });
        }
        return true;
      } catch (err) {
        setMessagesBySession((prev) => ({
          ...prev,
          [targetSessionId]: (prev[targetSessionId] ?? []).filter((m) => m.id !== optimisticId)
        }));
        pushToast({
          title: '消息发送失败',
          description: err instanceof Error ? err.message : '请检查服务端连接',
          tone: 'danger'
        });
        return false;
      } finally {
        setSendingMessage(false);
      }
    },
    [pushToast]
  );

  const stopActiveTask = useCallback(async () => {
    const targetSessionId = activeSessionIdRef.current;
    try {
      await api.stopSessionTask(targetSessionId);
      pushToast({ title: '已发送停止指令', description: '当前执行流正在安全收口', tone: 'warning' });
    } catch (err) {
      pushToast({
        title: '停止任务失败',
        description: err instanceof Error ? err.message : '请求异常',
        tone: 'danger'
      });
    }
  }, [pushToast]);

  /* Sandbox Actions */
  const ensureSandbox = useCallback(async () => {
    setSandboxBusy(true);
    try {
      const res = await api.ensureSandbox();
      setSandbox(res.sandbox);
      pushToast({
        title: '共享云计算机已就绪',
        description: `${res.sandbox.templateName}${res.sandbox.sandboxId ? ` · ${res.sandbox.sandboxId.slice(0, 8)}` : ''}`,
        tone: 'success'
      });
    } catch (err) {
      pushToast({
        title: '唤醒沙箱失败',
        description: err instanceof Error ? err.message : '请稍后重试',
        tone: 'danger'
      });
    } finally {
      setSandboxBusy(false);
    }
  }, [pushToast]);

  const restartSandboxServices = useCallback(async () => {
    setSandboxBusy(true);
    try {
      const res = await api.restartSandboxServices();
      setSandbox(res.sandbox);
      pushToast({
        title: '桌面与终端服务已重启',
        description: 'noVNC、ttyd 与 Chromium CDP 已重新挂载',
        tone: 'success'
      });
    } catch (err) {
      pushToast({
        title: '重启计算机服务失败',
        description: err instanceof Error ? err.message : '请稍后重试',
        tone: 'danger'
      });
    } finally {
      setSandboxBusy(false);
    }
  }, [pushToast]);

  const refreshSandboxScreenshot = useCallback(async () => {
    try {
      const res = await api.captureScreenshot();
      if (res.screenshotUrl) {
        setSandbox((prev) => ({ ...prev, latestScreenshotUrl: res.screenshotUrl }));
        return res.screenshotUrl;
      }
      return null;
    } catch (err) {
      pushToast({
        title: '无法抓取实时画面',
        description: err instanceof Error ? err.message : '请先唤醒共享沙箱',
        tone: 'warning'
      });
      return null;
    }
  }, [pushToast]);

  /* Scrubber Sync */
  const selectActionFrame = useCallback((action: ToolActionFrame) => {
    setSelectedActionId(action.id);
    setComputerLiveFollow(false);
    setComputerTab('screen');
    setComputerOpen(true);
    setMobilePane('computer');
  }, []);

  const selectActionIndex = useCallback(
    (index: number) => {
      if (activeActionFrames.length === 0) return;
      const clamped = Math.max(0, Math.min(index, activeActionFrames.length - 1));
      const frame = activeActionFrames[clamped];
      if (!frame) return;
      setSelectedActionId(frame.id);
      setComputerLiveFollow(clamped === activeActionFrames.length - 1);
    },
    [activeActionFrames]
  );

  const prefillComposer = useCallback((text: string) => {
    setComposerDraft(text);
    setComposerFocusNonce((n) => n + 1);
    setPersonalDrawerTab(null);
    setMobilePane('chat');
  }, []);

  /* Personal Space Hub Actions */
  const openPersonalDrawer = useCallback(
    (tab: PersonalDrawerTab) => {
      setPersonalDrawerTab(tab);
      void refreshPersonalData(tab);
    },
    [refreshPersonalData]
  );

  const closePersonalDrawer = useCallback(() => {
    setPersonalDrawerTab(null);
  }, []);

  const createMemory = useCallback(
    async (payload: { category: MemoryRecord['category']; content: string; pinned?: boolean }) => {
      const res = await api.createMemory(payload);
      setMemories((prev) => [res.memory, ...prev.filter((m) => m.id !== res.memory.id)]);
      pushToast({ title: '已写入长期记忆', tone: 'success' });
    },
    [pushToast]
  );

  const toggleMemoryPin = useCallback(
    async (memory: MemoryRecord) => {
      const updated = await api.updateMemoryPin(memory, !memory.pinned);
      setMemories((prev) => [
        updated,
        ...prev.filter((m) => m.id !== memory.id && m.id !== updated.id)
      ]);
    },
    []
  );

  const deleteMemory = useCallback(
    async (id: string) => {
      await api.deleteMemory(id);
      setMemories((prev) => prev.filter((m) => m.id !== id));
    },
    []
  );

  const createGoal = useCallback(
    async (payload: { title: string; description?: string }) => {
      const res = await api.createGoal(payload);
      setGoals((prev) => [res.goal, ...prev]);
      pushToast({ title: '长期目标已创建', tone: 'success' });
    },
    [pushToast]
  );

  const updateGoal = useCallback(
    async (
      id: string,
      payload: { title?: string; status?: 'active' | 'completed'; note?: string }
    ) => {
      const res = await api.updateGoal(id, payload);
      setGoals((prev) => prev.map((g) => (g.id === id ? res.goal : g)));
    },
    []
  );

  const deleteGoal = useCallback(async (id: string) => {
    await api.deleteGoal(id);
    setGoals((prev) => prev.filter((g) => g.id !== id));
  }, []);

  const createAutomation = useCallback(
    async (payload: {
      name: string;
      cronExpression: string;
      prompt: string;
      targetSessionId?: string;
    }) => {
      const res = await api.createAutomation(payload);
      setAutomations((prev) => [res.automation, ...prev]);
      pushToast({ title: '定时自动化已创建', description: payload.cronExpression, tone: 'success' });
    },
    [pushToast]
  );

  const updateAutomation = useCallback(
    async (
      id: string,
      payload: { enabled?: boolean; name?: string; cronExpression?: string; prompt?: string }
    ) => {
      const res = await api.updateAutomation(id, payload);
      setAutomations((prev) => prev.map((a) => (a.id === id ? res.automation : a)));
    },
    []
  );

  const deleteAutomation = useCallback(async (id: string) => {
    await api.deleteAutomation(id);
    setAutomations((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const value: WorkspaceContextValue = {
    theme,
    toggleTheme,
    sidebarOpen,
    setSidebarOpen,
    computerOpen,
    setComputerOpen,
    computerFullscreen,
    setComputerFullscreen,
    computerTab,
    setComputerTab,
    mobilePane,
    setMobilePane,
    sseState,
    sandbox,
    sandboxBusy,
    ensureSandbox,
    restartSandboxServices,
    refreshSandboxScreenshot,
    sessions,
    activeSessionId: activeSession.id,
    activeSession,
    activeMessages,
    activeTasks,
    activeArtifacts,
    activeActionFrames,
    sessionLoading,
    sendingMessage,
    selectSession,
    createSideChat,
    renameSession,
    deleteSession,
    sendMessage,
    stopActiveTask,
    computerLiveFollow,
    setComputerLiveFollow,
    selectedActionId,
    selectActionFrame,
    selectActionIndex,
    selectedFilePath,
    setSelectedFilePath,
    openFileInComputer,
    filesRefreshNonce,
    bumpFilesRefresh,
    composerDraft,
    setComposerDraft,
    composerFocusNonce,
    prefillComposer,
    personalDrawerTab,
    openPersonalDrawer,
    closePersonalDrawer,
    memories,
    goals,
    automations,
    skills,
    allArtifacts,
    refreshPersonalData,
    createMemory,
    toggleMemoryPin,
    deleteMemory,
    createGoal,
    updateGoal,
    deleteGoal,
    createAutomation,
    updateAutomation,
    deleteAutomation,
    toasts,
    pushToast,
    dismissToast
  };

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace must be used inside WorkspaceProvider');
  }
  return ctx;
}
