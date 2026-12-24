import type {
  ArtifactRecord,
  AutomationRecord,
  ChatMessage,
  GoalRecord,
  MemoryRecord,
  SessionSummary,
  SharedSandboxInfo,
  SkillSummary,
  TaskRunRecord,
  WorkspaceFileEntry
} from '@manus-next/shared';

export interface HealthResponse {
  ok: boolean;
  version: string;
  sandbox: SharedSandboxInfo;
  models?: {
    parent: string;
    child: string;
    childPro: string;
  };
}

export interface SessionDetailResponse {
  session: SessionSummary;
  messages: ChatMessage[];
  tasks: TaskRunRecord[];
  artifacts: ArtifactRecord[];
}

export interface SendMessageResponse {
  userMessage: ChatMessage;
  accepted: boolean;
  activeTaskId?: string | null;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...init,
    headers
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          detail = parsed.error || parsed.message || text.slice(0, 200);
        } catch {
          detail = text.slice(0, 200);
        }
      }
    } catch {
      // ignore read errors
    }
    throw new ApiError(res.status, detail);
  }

  return (await res.json()) as T;
}

export const api = {
  /* Health */
  getHealth: () => requestJson<HealthResponse>('/api/health'),

  /* Sessions & Dual-Channel Messaging */
  listSessions: () => requestJson<{ sessions: SessionSummary[] }>('/api/sessions'),

  createSession: (payload: { title?: string; kind?: 'side' } = {}) =>
    requestJson<{ session: SessionSummary }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ kind: 'side', ...payload })
    }),

  getSessionDetail: (sessionId: string) =>
    requestJson<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`),

  renameSession: (sessionId: string, title: string) =>
    requestJson<{ session: SessionSummary }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title })
    }),

  deleteSession: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE'
    }),

  sendMessage: (
    sessionId: string,
    payload: { content: string; proMode?: boolean; attachmentPaths?: string[] }
  ) =>
    requestJson<SendMessageResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      }
    ),

  stopSessionTask: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
      method: 'POST'
    }),

  /* Shared E2B Computer Sandbox */
  getSandboxStatus: () => requestJson<{ sandbox: SharedSandboxInfo }>('/api/sandbox/status'),

  ensureSandbox: () =>
    requestJson<{ sandbox: SharedSandboxInfo }>('/api/sandbox/ensure', {
      method: 'POST'
    }),

  restartSandboxServices: () =>
    requestJson<{ sandbox: SharedSandboxInfo }>('/api/sandbox/restart-services', {
      method: 'POST'
    }),

  captureScreenshot: () =>
    requestJson<{ screenshotUrl: string; capturedAt: string }>('/api/sandbox/screenshot'),

  listFiles: (dirPath?: string) => {
    const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
    return requestJson<{ path: string; entries: WorkspaceFileEntry[] }>(
      `/api/sandbox/files${qs}`
    );
  },

  readFileContent: (filePath: string) =>
    requestJson<{ content: string; mimeType: string }>(
      `/api/sandbox/files/content?path=${encodeURIComponent(filePath)}`
    ),

  writeFileContent: (filePath: string, content: string) =>
    requestJson<{ ok: boolean }>('/api/sandbox/files/content', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, content })
    }),

  uploadFile: (file: File, dir?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (dir) {
      form.append('dir', dir);
    }
    return requestJson<{ path: string; entry: WorkspaceFileEntry }>('/api/sandbox/files/upload', {
      method: 'POST',
      body: form
    });
  },

  getRawFileUrl: (filePath: string, cacheBust?: string | number) => {
    const base = `/api/sandbox/files/content?path=${encodeURIComponent(filePath)}&raw=1`;
    return cacheBust !== undefined ? `${base}&v=${encodeURIComponent(String(cacheBust))}` : base;
  },

  /* Personal Memory */
  listMemories: () => requestJson<{ memories: MemoryRecord[] }>('/api/memories'),

  createMemory: (payload: {
    category: MemoryRecord['category'];
    content: string;
    pinned?: boolean;
  }) =>
    requestJson<{ memory: MemoryRecord }>('/api/memories', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateMemoryPin: async (memory: MemoryRecord, pinned: boolean): Promise<MemoryRecord> => {
    try {
      const res = await requestJson<{ memory: MemoryRecord }>(
        `/api/memories/${encodeURIComponent(memory.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ pinned })
        }
      );
      return res.memory;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
        const created = await api.createMemory({
          category: memory.category,
          content: memory.content,
          pinned
        });
        await api.deleteMemory(memory.id).catch(() => undefined);
        return created.memory;
      }
      throw err;
    }
  },

  deleteMemory: (memoryId: string) =>
    requestJson<{ ok: boolean }>(`/api/memories/${encodeURIComponent(memoryId)}`, {
      method: 'DELETE'
    }),

  /* Goals */
  listGoals: () => requestJson<{ goals: GoalRecord[] }>('/api/goals'),

  createGoal: (payload: { title: string; description?: string }) =>
    requestJson<{ goal: GoalRecord }>('/api/goals', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateGoal: (
    goalId: string,
    payload: { title?: string; status?: 'active' | 'completed'; note?: string }
  ) =>
    requestJson<{ goal: GoalRecord }>(`/api/goals/${encodeURIComponent(goalId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    }),

  deleteGoal: (goalId: string) =>
    requestJson<{ ok: boolean }>(`/api/goals/${encodeURIComponent(goalId)}`, {
      method: 'DELETE'
    }),

  /* Automations */
  listAutomations: () => requestJson<{ automations: AutomationRecord[] }>('/api/automations'),

  createAutomation: (payload: {
    name: string;
    cronExpression: string;
    prompt: string;
    targetSessionId?: string;
  }) =>
    requestJson<{ automation: AutomationRecord }>('/api/automations', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateAutomation: (
    automationId: string,
    payload: {
      enabled?: boolean;
      name?: string;
      cronExpression?: string;
      prompt?: string;
    }
  ) =>
    requestJson<{ automation: AutomationRecord }>(
      `/api/automations/${encodeURIComponent(automationId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload)
      }
    ),

  deleteAutomation: (automationId: string) =>
    requestJson<{ ok: boolean }>(`/api/automations/${encodeURIComponent(automationId)}`, {
      method: 'DELETE'
    }),

  /* Skills & Artifacts */
  listSkills: () => requestJson<{ skills: SkillSummary[] }>('/api/skills'),

  listArtifacts: () => requestJson<{ artifacts: ArtifactRecord[] }>('/api/artifacts')
};
