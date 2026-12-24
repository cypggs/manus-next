import { useState } from 'react';
import {
  ExternalLink,
  Eye,
  Hand,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';

export function InteractiveDesktopView() {
  const { sandbox, sandboxBusy, ensureSandbox, restartSandboxServices } = useWorkspace();
  const [takeOver, setTakeOver] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [forceConnect, setForceConnect] = useState(false);

  const isReady = sandbox.status === 'ready' || forceConnect;
  const baseUrl = sandbox.desktopEmbedUrl || '/api/computer/desktop/desktop.html';
  const iframeSrc = reloadNonce > 0 ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}r=${reloadNonce}` : baseUrl;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Control Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3.5 py-2">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
              takeOver
                ? 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]'
                : 'bg-[var(--bg-active)] text-[var(--ink-secondary)]'
            }`}
          >
            {takeOver ? <Hand className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            {takeOver ? '已接管控制 · 键鼠直通' : '观察模式 · 防误触'}
          </span>

          <span className="hidden items-center gap-1 text-[11px] text-[var(--ink-muted)] xl:inline-flex">
            <ShieldCheck className="h-3 w-3 text-[var(--accent-live)]" />
            零密钥服务端反代
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {isReady && (
            <button
              type="button"
              onClick={() => setTakeOver((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-semibold transition ${
                takeOver
                  ? 'border border-[var(--accent-steer)]/40 bg-[var(--accent-steer-soft)] text-[var(--accent-steer)] hover:brightness-110'
                  : 'bg-[var(--cta-bg)] text-[var(--cta-ink)] hover:bg-[var(--cta-bg-hover)]'
              }`}
            >
              {takeOver ? (
                <>
                  <Eye className="h-3 w-3" />
                  释放控制
                </>
              ) : (
                <>
                  <Hand className="h-3 w-3" />
                  接管控制
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            title="重连远程桌面画面"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            重连
          </button>

          <a
            href={baseUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在新窗口打开独立远程桌面"
            className="inline-flex items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
          >
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>

      {/* Desktop Canvas */}
      <div className="relative min-h-0 flex-1 bg-[#0b0b0a]">
        {!isReady ? (
          <div className="flex h-full flex-col items-center justify-center p-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)]">
              {sandboxBusy || sandbox.status === 'booting' ? (
                <Loader2 className="h-5 w-5 animate-spin text-[var(--accent-steer)]" />
              ) : (
                <Monitor className="h-5 w-5" />
              )}
            </div>
            <h3 className="mt-4 text-[14.5px] font-semibold text-[var(--ink-primary)]">
              交互式远程桌面（noVNC）
            </h3>
            <p className="mt-1.5 max-w-[360px] text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
              一键唤醒全会话共享的 E2B Linux 桌面与 Chromium 浏览器，随时观看执行或接管鼠标键盘直接操作。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={sandboxBusy}
                onClick={() => void ensureSandbox()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cta-bg)] px-4 py-2 text-[12.5px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {sandboxBusy ? '正在启动共享电脑…' : '唤醒共享桌面'}
              </button>
              <button
                type="button"
                onClick={() => setForceConnect(true)}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--ink-secondary)] transition hover:text-[var(--ink-primary)]"
              >
                直接连接桌面
              </button>
            </div>
          </div>
        ) : (
          <div
            className={`relative h-full w-full ${
              takeOver ? 'ring-2 ring-inset ring-[var(--accent-steer)]' : ''
            }`}
          >
            <iframe
              key={`desktop-${reloadNonce}`}
              src={iframeSrc}
              title="Manus Next Interactive Remote Desktop"
              allow="clipboard-read; clipboard-write"
              className="h-full w-full border-0 bg-[#0b0b0a]"
            />

            {/* Observation Mode Shield Overlay */}
            {!takeOver && (
              <div className="absolute inset-0 flex flex-col items-center justify-end bg-transparent pb-5">
                <div className="flex items-center gap-2.5 rounded-full border border-white/15 bg-[#151513]/88 px-3.5 py-2 text-[12px] text-[#f4f1ea] shadow-xl backdrop-blur-md">
                  <Eye className="h-3.5 w-3.5 text-[var(--accent-live)]" />
                  <span>当前为观察模式</span>
                  <button
                    type="button"
                    onClick={() => setTakeOver(true)}
                    className="rounded-full bg-[#f4f1ea] px-3 py-0.5 text-[11.5px] font-semibold text-[#141311] transition hover:bg-white"
                  >
                    一键接管电脑
                  </button>
                  <button
                    type="button"
                    disabled={sandboxBusy}
                    onClick={() => void restartSandboxServices()}
                    className="rounded-full border border-white/15 px-2.5 py-0.5 text-[11px] text-white/75 transition hover:border-white/30 hover:text-white"
                  >
                    重启桌面
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
