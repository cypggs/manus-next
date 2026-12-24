import { useState } from 'react';
import { ExternalLink, Loader2, Play, RefreshCw, Terminal } from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';

export function LiveTerminalView() {
  const { sandbox, sandboxBusy, ensureSandbox, restartSandboxServices } = useWorkspace();
  const [reloadNonce, setReloadNonce] = useState(0);
  const [forceConnect, setForceConnect] = useState(false);

  const isReady = sandbox.status === 'ready' || forceConnect;
  const baseUrl = sandbox.terminalEmbedUrl || '/api/computer/terminal/';
  const iframeSrc =
    reloadNonce > 0 ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}r=${reloadNonce}` : baseUrl;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Terminal Top Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-live)]" />
          <span className="truncate font-mono text-[11.5px] text-[var(--ink-primary)]">
            {sandbox.workspaceRoot || '/home/user/workspace'}
          </span>
          <span className="hidden rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-muted)] sm:inline">
            ttyd WebSocket
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            title="重连终端会话"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            重连
          </button>

          {isReady && (
            <button
              type="button"
              disabled={sandboxBusy}
              onClick={() => void restartSandboxServices()}
              className="hidden items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] sm:inline-flex"
            >
              重启服务
            </button>
          )}

          <a
            href={baseUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在新窗口打开终端"
            className="inline-flex items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
          >
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>

      {/* Terminal Viewport */}
      <div className="relative min-h-0 flex-1 bg-[#0b0b0a]">
        {!isReady ? (
          <div className="flex h-full flex-col items-center justify-center p-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)]">
              {sandboxBusy || sandbox.status === 'booting' ? (
                <Loader2 className="h-5 w-5 animate-spin text-[var(--accent-steer)]" />
              ) : (
                <Terminal className="h-5 w-5" />
              )}
            </div>
            <h3 className="mt-4 text-[14.5px] font-semibold text-[var(--ink-primary)]">
              实时交互终端（ttyd）
            </h3>
            <p className="mt-1.5 max-w-[360px] text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
              直接接入共享 Linux 沙箱 Shell，随时查看进程或亲手在{' '}
              <code className="font-mono text-[var(--ink-primary)]">/home/user/workspace</code>{' '}
              敲命令。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={sandboxBusy}
                onClick={() => void ensureSandbox()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cta-bg)] px-4 py-2 text-[12.5px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {sandboxBusy ? '正在启动终端…' : '唤醒共享终端'}
              </button>
              <button
                type="button"
                onClick={() => setForceConnect(true)}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
              >
                直接连接终端
              </button>
            </div>
          </div>
        ) : (
          <iframe
            key={`terminal-${reloadNonce}`}
            src={iframeSrc}
            title="Manus Next Live Terminal"
            allow="clipboard-read; clipboard-write"
            className="h-full w-full border-0 bg-[#0b0b0a]"
          />
        )}
      </div>
    </div>
  );
}
