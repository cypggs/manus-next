import { Monitor, Play, RefreshCw, Terminal, Globe } from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';
import { shortSandboxId } from '../../lib/format';
import { SandboxStatusDot, sandboxStatusLabel } from '../common/StatusDot';

export function SharedComputerCapsule() {
  const {
    sandbox,
    sandboxBusy,
    ensureSandbox,
    restartSandboxServices,
    setComputerOpen,
    setComputerTab,
    setMobilePane
  } = useWorkspace();

  const isReady = sandbox.status === 'ready';
  const isBooting = sandbox.status === 'booting' || sandbox.status === 'reconnecting' || sandboxBusy;

  const openDesktop = () => {
    setComputerTab(isReady ? 'desktop' : 'screen');
    setComputerOpen(true);
    setMobilePane('computer');
  };

  return (
    <div className="mx-3 mb-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 shadow-[0_1px_2px_rgba(0,0,0,0.06)]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={openDesktop}
          className="group flex min-w-0 items-center gap-2 text-left"
          title="打开共享云计算机"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] transition group-hover:border-[var(--border-strong)]">
            <Monitor className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[12px] font-semibold tracking-tight text-[var(--ink-primary)]">
                共享云计算机
              </span>
              <SandboxStatusDot status={isBooting ? 'booting' : sandbox.status} />
            </div>
            <div className="truncate font-mono text-[10.5px] text-[var(--ink-muted)]">
              {sandbox.templateName}
            </div>
          </div>
        </button>

        <span
          className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${
            isReady
              ? 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]'
              : isBooting
                ? 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]'
                : sandbox.status === 'error'
                  ? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger)]'
                  : 'bg-[var(--bg-hover)] text-[var(--ink-secondary)]'
          }`}
        >
          {isBooting ? '启动中' : sandboxStatusLabel(sandbox.status)}
        </span>
      </div>

      {/* Instance ID + service indicators */}
      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
        <div className="flex items-center gap-2 text-[10.5px] text-[var(--ink-muted)]">
          <span className="rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)]">
            {shortSandboxId(sandbox.sandboxId)}
          </span>
          <span
            className={`inline-flex items-center gap-0.5 ${
              sandbox.desktopReady ? 'text-[var(--accent-live)]' : 'text-[var(--ink-muted)]/60'
            }`}
            title={sandbox.desktopReady ? 'noVNC 远程桌面就绪' : '远程桌面未启动'}
          >
            <Monitor className="h-3 w-3" />
          </span>
          <span
            className={`inline-flex items-center gap-0.5 ${
              sandbox.terminalReady ? 'text-[var(--accent-live)]' : 'text-[var(--ink-muted)]/60'
            }`}
            title={sandbox.terminalReady ? 'ttyd 实时终端就绪' : '终端未启动'}
          >
            <Terminal className="h-3 w-3" />
          </span>
          <span
            className={`inline-flex items-center gap-0.5 ${
              sandbox.browserCdpReady ? 'text-[var(--accent-live)]' : 'text-[var(--ink-muted)]/60'
            }`}
            title={sandbox.browserCdpReady ? 'Chromium CDP 就绪' : '浏览器未启动'}
          >
            <Globe className="h-3 w-3" />
          </span>
        </div>

        <div className="flex items-center gap-1">
          {!isReady ? (
            <button
              type="button"
              disabled={isBooting}
              onClick={() => void ensureSandbox()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--cta-bg)] px-2 py-1 text-[11px] font-medium text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-50"
            >
              <Play className="h-2.5 w-2.5 fill-current" />
              {isBooting ? '唤醒中' : '唤醒'}
            </button>
          ) : (
            <button
              type="button"
              disabled={isBooting}
              onClick={() => void restartSandboxServices()}
              title="重启桌面 / 终端 / 浏览器服务"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2 py-1 text-[10.5px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--ink-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-2.5 w-2.5 ${isBooting ? 'animate-spin' : ''}`} />
              重启服务
            </button>
          )}
        </div>
      </div>

      <div className="mt-1.5 text-[10.5px] leading-snug text-[var(--ink-muted)]">
        主会话与所有旁聊共享此持久化电脑与工作区
      </div>
    </div>
  );
}
