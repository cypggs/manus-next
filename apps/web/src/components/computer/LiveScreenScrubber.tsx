import { useState } from 'react';
import type { ToolActionFrame, ToolCategory } from '@manus-next/shared';
import {
  Camera,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Globe,
  ListChecks,
  Loader2,
  Monitor,
  Play,
  Radio,
  SkipBack,
  SkipForward,
  Terminal
} from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';
import { formatClockTime, isLikelyFilePath } from '../../lib/format';

const CATEGORY_LABEL: Record<ToolCategory, string> = {
  bash: '终端执行',
  file: '文件操作',
  browser: '浏览网页',
  desktop: '桌面操控',
  plan: '任务规划',
  memory: '记忆检索',
  artifact: '产物交付'
};

export function LiveScreenScrubber() {
  const {
    sandbox,
    sandboxBusy,
    ensureSandbox,
    refreshSandboxScreenshot,
    activeActionFrames,
    selectedActionId,
    computerLiveFollow,
    setComputerLiveFollow,
    selectActionIndex,
    setComputerTab,
    openFileInComputer
  } = useWorkspace();

  const [capturing, setCapturing] = useState(false);
  const [consoleExpanded, setConsoleExpanded] = useState(true);

  const totalFrames = activeActionFrames.length;
  const currentIndex =
    totalFrames === 0
      ? -1
      : Math.max(
          0,
          selectedActionId
            ? activeActionFrames.findIndex((f) => f.id === selectedActionId)
            : totalFrames - 1
        );

  const resolvedIndex = currentIndex >= 0 ? currentIndex : totalFrames - 1;
  const currentFrame: ToolActionFrame | null =
    resolvedIndex >= 0 ? activeActionFrames[resolvedIndex] ?? null : null;

  const displayScreenshot =
    currentFrame?.screenshotUrl ||
    (computerLiveFollow ? sandbox.latestScreenshotUrl : null) ||
    null;

  const handleCapture = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      await refreshSandboxScreenshot();
    } finally {
      setCapturing(false);
    }
  };

  const handleJumpLive = () => {
    setComputerLiveFollow(true);
    if (totalFrames > 0) {
      selectActionIndex(totalFrames - 1);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Action Header Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {currentFrame ? (
            <>
              <span className="shrink-0 rounded-md bg-[var(--bg-active)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--ink-primary)]">
                {CATEGORY_LABEL[currentFrame.category] ?? currentFrame.toolName}
              </span>
              <span className="truncate text-[12.5px] font-medium text-[var(--ink-primary)]">
                {currentFrame.label}
              </span>
              <span className="hidden shrink-0 font-mono text-[10.5px] text-[var(--ink-muted)] sm:inline">
                {formatClockTime(currentFrame.startedAt)}
              </span>
            </>
          ) : (
            <span className="text-[12px] text-[var(--ink-secondary)]">
              实时计算机观察视口 · 等待或查看执行动作
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {currentFrame && isLikelyFilePath(currentFrame.targetRef) && (
            <button
              type="button"
              onClick={() => openFileInComputer(currentFrame.targetRef!)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
            >
              <FolderOpen className="h-3 w-3 text-[var(--accent-brand)]" />
              查看文件
            </button>
          )}
          <button
            type="button"
            disabled={capturing}
            onClick={() => void handleCapture()}
            title="从共享云电脑抓取最新屏幕截图"
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            {capturing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Camera className="h-3 w-3" />
            )}
            刷新画面
          </button>
        </div>
      </div>

      {/* Main Viewport Stage */}
      <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-3.5">
        {displayScreenshot ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {/* High-DPI Computer Screen Bezel */}
            <div className="relative flex min-h-[240px] flex-1 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-default)] bg-[#0c0c0b]">
              <img
                src={displayScreenshot}
                alt={currentFrame?.label || '共享云计算机画面'}
                className="max-h-full max-w-full object-contain"
              />
              <a
                href={displayScreenshot}
                target="_blank"
                rel="noopener noreferrer"
                title="在新标签页查看原图"
                className="absolute top-2.5 right-2.5 flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-black/60 text-white/80 backdrop-blur transition hover:bg-black/80 hover:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>

            {/* Collapsible Action I/O Drawer under Screenshot */}
            {currentFrame && (currentFrame.inputPreview || currentFrame.outputPreview) && (
              <div className="shrink-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <button
                  type="button"
                  onClick={() => setConsoleExpanded((v) => !v)}
                  className="flex w-full items-center justify-between px-3 py-1.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <span className="font-mono">
                    {currentFrame.toolName} · 输入与执行输出
                  </span>
                  {consoleExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronUp className="h-3.5 w-3.5" />
                  )}
                </button>
                {consoleExpanded && (
                  <div className="thin-scroll max-h-44 overflow-y-auto border-t border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono text-[11.5px] leading-relaxed">
                    {currentFrame.inputPreview && (
                      <div className="text-[var(--ink-primary)]">
                        <span className="mr-1.5 text-[var(--accent-live)]">$</span>
                        {currentFrame.inputPreview}
                      </div>
                    )}
                    {currentFrame.outputPreview && (
                      <pre className="mt-2 whitespace-pre-wrap text-[var(--ink-secondary)]">
                        {currentFrame.outputPreview}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : currentFrame ? (
          /* Authentic Manus Console / Editor Action Frame Inspector */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--code-bg)] shadow-[var(--shadow-card)]">
            {/* Window Chrome */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2">
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-strong)]" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-strong)]" />
                  <span className="h-2.5 w-2.5 rounded-full bg-[var(--border-strong)]" />
                </div>
                <span className="ml-1 inline-flex items-center gap-1.5 font-mono text-[11.5px] text-[var(--ink-secondary)]">
                  {currentFrame.category === 'bash' ? (
                    <Terminal className="h-3.5 w-3.5 text-[var(--accent-live)]" />
                  ) : currentFrame.category === 'browser' ? (
                    <Globe className="h-3.5 w-3.5 text-[var(--accent-info)]" />
                  ) : currentFrame.category === 'file' ? (
                    <FileCode2 className="h-3.5 w-3.5 text-[var(--accent-brand)]" />
                  ) : (
                    <ListChecks className="h-3.5 w-3.5 text-[var(--accent-steer)]" />
                  )}
                  {currentFrame.targetRef || currentFrame.toolName}
                </span>
              </div>

              <span
                className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                  currentFrame.status === 'running'
                    ? 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]'
                    : currentFrame.status === 'failed'
                      ? 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger)]'
                      : 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]'
                }`}
              >
                {currentFrame.status === 'running'
                  ? '执行中…'
                  : currentFrame.status === 'failed'
                    ? '执行失败'
                    : '已完成'}
              </span>
            </div>

            <div className="thin-scroll flex-1 space-y-4 overflow-y-auto p-4 font-mono text-[12px] leading-relaxed">
              <div>
                <div className="mb-1 text-[10.5px] tracking-wider text-[var(--ink-muted)] uppercase">
                  Command / Input
                </div>
                <pre className="whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 p-3 text-[var(--ink-primary)]">
                  {currentFrame.inputPreview || currentFrame.label}
                </pre>
              </div>

              <div>
                <div className="mb-1 text-[10.5px] tracking-wider text-[var(--ink-muted)] uppercase">
                  Output / Observation
                </div>
                <pre className="whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-3 text-[var(--ink-secondary)]">
                  {currentFrame.outputPreview ||
                    (currentFrame.status === 'running'
                      ? '正在等待沙箱返回输出…'
                      : '动作已执行完成（无额外标准输出）。')}
                </pre>
              </div>
            </div>
          </div>
        ) : (
          /* Idle / Standby Computer Stage */
          <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)]/45 p-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-[var(--shadow-card)]">
              <Monitor className="h-5 w-5" />
            </div>
            <h3 className="mt-4 text-[14.5px] font-semibold text-[var(--ink-primary)]">
              Manus&apos;s Computer 实时观察台
            </h3>
            <p className="mt-1.5 max-w-[340px] text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
              当智能体开始在共享 Linux 沙箱执行命令、操作可视化浏览器或生成产物时，每一步画面与输出都会在此实时回放。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              {sandbox.status !== 'ready' ? (
                <button
                  type="button"
                  disabled={sandboxBusy}
                  onClick={() => void ensureSandbox()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cta-bg)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {sandboxBusy ? '正在唤醒云电脑…' : '提前唤醒共享云电脑'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCapture()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cta-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)]"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    抓取当前屏幕
                  </button>
                  <button
                    type="button"
                    onClick={() => setComputerTab('desktop')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--ink-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <Monitor className="h-3.5 w-3.5" />
                    进入远程桌面
                  </button>
                  <button
                    type="button"
                    onClick={() => setComputerTab('terminal')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--ink-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    打开终端
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Signature Manus Timeline Scrubber Footer */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={totalFrames === 0 || resolvedIndex <= 0}
              onClick={() => selectActionIndex(resolvedIndex - 1)}
              title="上一步"
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-35"
            >
              <SkipBack className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={totalFrames === 0 || resolvedIndex >= totalFrames - 1}
              onClick={() => selectActionIndex(resolvedIndex + 1)}
              title="下一步"
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-35"
            >
              <SkipForward className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Range Slider */}
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <input
              type="range"
              aria-label="执行步骤时间轴回放"
              min={0}
              max={Math.max(0, totalFrames - 1)}
              value={Math.max(0, resolvedIndex)}
              disabled={totalFrames <= 1}
              onChange={(e) => selectActionIndex(Number(e.target.value))}
              className="scrubber-range w-full disabled:opacity-40"
            />
            <span className="shrink-0 font-mono text-[11px] text-[var(--ink-muted)]">
              {totalFrames > 0 ? `${resolvedIndex + 1} / ${totalFrames}` : '0 / 0'}
            </span>
          </div>

          {/* Live Follow Toggle */}
          <button
            type="button"
            onClick={handleJumpLive}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
              computerLiveFollow
                ? 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]'
                : 'border border-[var(--border-default)] bg-[var(--bg-recessed)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <Radio className={`h-3 w-3 ${computerLiveFollow ? 'animate-pulse' : ''}`} />
            {computerLiveFollow ? 'Live 跟随' : '回到 Live'}
          </button>
        </div>
      </div>
    </div>
  );
}
