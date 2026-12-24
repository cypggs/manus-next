import type { SandboxLifecycleStatus, SessionRunState } from '@manus-next/shared';

export function SessionStatusDot({
  state,
  size = 'sm'
}: {
  state: SessionRunState;
  size?: 'xs' | 'sm';
}) {
  const dim = size === 'xs' ? 'h-1.5 w-1.5' : 'h-2 w-2';
  const colorMap: Record<SessionRunState, string> = {
    idle: 'bg-[var(--ink-muted)]/55',
    thinking: 'bg-[var(--accent-info)]',
    executing: 'bg-[var(--accent-live)]',
    steering: 'bg-[var(--accent-steer)]',
    error: 'bg-[var(--accent-danger)]'
  };
  const pulsing = state === 'executing' || state === 'steering' || state === 'thinking';

  return (
    <span className={`relative inline-flex shrink-0 items-center justify-center ${dim}`}>
      {pulsing && (
        <span
          className={`absolute inset-0 rounded-full ${colorMap[state]} animate-pulse-ring`}
        />
      )}
      <span className={`relative rounded-full ${dim} ${colorMap[state]}`} />
    </span>
  );
}

export function SandboxStatusDot({ status }: { status: SandboxLifecycleStatus }) {
  const colorMap: Record<SandboxLifecycleStatus, string> = {
    ready: 'bg-[var(--accent-live)]',
    booting: 'bg-[var(--accent-steer)]',
    reconnecting: 'bg-[var(--accent-steer)]',
    paused: 'bg-[var(--ink-muted)]',
    uninitialized: 'bg-[var(--ink-muted)]/60',
    error: 'bg-[var(--accent-danger)]'
  };
  const pulsing = status === 'ready' || status === 'booting' || status === 'reconnecting';

  return (
    <span className="relative inline-flex h-2 w-2 shrink-0 items-center justify-center">
      {pulsing && (
        <span
          className={`absolute inset-0 rounded-full ${colorMap[status]} animate-pulse-ring`}
        />
      )}
      <span className={`relative h-2 w-2 rounded-full ${colorMap[status]}`} />
    </span>
  );
}

export function sessionRunStateLabel(state: SessionRunState): string {
  switch (state) {
    case 'executing':
      return '执行中';
    case 'steering':
      return '同步指令';
    case 'thinking':
      return '思考中';
    case 'error':
      return '异常';
    default:
      return '空闲';
  }
}

export function sandboxStatusLabel(status: SandboxLifecycleStatus): string {
  switch (status) {
    case 'ready':
      return '在线就绪';
    case 'booting':
      return '启动中';
    case 'reconnecting':
      return '重连中';
    case 'paused':
      return '已休眠';
    case 'error':
      return '异常';
    default:
      return '待唤醒';
  }
}
