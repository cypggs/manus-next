import { useEffect, useState } from 'react';
import {
  FolderOpen,
  Maximize2,
  Minimize2,
  Monitor,
  PanelRightClose,
  PlayCircle,
  Terminal
} from 'lucide-react';
import { type ComputerTab, useWorkspace } from '../../lib/workspaceStore';
import { shortSandboxId } from '../../lib/format';
import { SandboxStatusDot } from '../common/StatusDot';
import { InteractiveDesktopView } from './InteractiveDesktopView';
import { LiveScreenScrubber } from './LiveScreenScrubber';
import { LiveTerminalView } from './LiveTerminalView';
import { WorkspaceFilesView } from './WorkspaceFilesView';

const TABS: Array<{
  id: ComputerTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'screen', label: '实时回放', icon: PlayCircle },
  { id: 'desktop', label: '远程桌面', icon: Monitor },
  { id: 'terminal', label: '终端', icon: Terminal },
  { id: 'files', label: '工作区', icon: FolderOpen }
];

export function ComputerWorkbench({ isResizing }: { isResizing: boolean }) {
  const {
    sandbox,
    computerTab,
    setComputerTab,
    setComputerOpen,
    computerFullscreen,
    setComputerFullscreen
  } = useWorkspace();

  // Preserve live sockets across tab switches. Once disconnected, only reopen
  // the selected view in a visible page, never every previously visited tab.
  const [mountedDesktop, setMountedDesktop] = useState(false);
  const [mountedTerminal, setMountedTerminal] = useState(false);

  useEffect(() => {
    if (sandbox.status !== 'ready') {
      setMountedDesktop(false);
      setMountedTerminal(false);
      return;
    }
    const mountSelected = () => {
      if (document.hidden) return;
      if (computerTab === 'desktop') setMountedDesktop(true);
      if (computerTab === 'terminal') setMountedTerminal(true);
    };
    mountSelected();
    document.addEventListener('visibilitychange', mountSelected);
    return () => document.removeEventListener('visibilitychange', mountSelected);
  }, [computerTab, sandbox.status]);

  return (
    <section className="relative flex h-full min-w-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      {/* Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <SandboxStatusDot status={sandbox.status} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--ink-primary)]">
                Manus&apos;s Computer
              </span>
              <span className="hidden shrink-0 rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-muted)] min-[1900px]:inline">
                {shortSandboxId(sandbox.sandboxId)}
              </span>
            </div>
          </div>
        </div>

        {/* 4-in-1 Segmented View Switcher — never shrink or wrap tab labels */}
        <div className="flex shrink-0 items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-0.5">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = computerTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setComputerTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1 text-[11.5px] font-medium transition ${
                  active
                    ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden whitespace-nowrap sm:inline">{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Expand / Collapse Controls */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setComputerFullscreen(!computerFullscreen)}
            title={computerFullscreen ? '退出全屏' : '全屏放大计算机工作台'}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {computerFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setComputerFullscreen(false);
              setComputerOpen(false);
            }}
            title="收起计算机面板"
            className="hidden h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] lg:flex"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Body — 4 Views with persistent Desktop & Terminal mounts */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div className={computerTab === 'screen' ? 'h-full' : 'hidden h-full'}>
          <LiveScreenScrubber />
        </div>

        {(mountedDesktop || (computerTab === 'desktop' && sandbox.status !== 'ready')) && (
          <div className={computerTab === 'desktop' ? 'h-full' : 'hidden h-full'}>
            <InteractiveDesktopView />
          </div>
        )}

        {(mountedTerminal || (computerTab === 'terminal' && sandbox.status !== 'ready')) && (
          <div className={computerTab === 'terminal' ? 'h-full' : 'hidden h-full'}>
            <LiveTerminalView />
          </div>
        )}

        <div className={computerTab === 'files' ? 'h-full' : 'hidden h-full'}>
          <WorkspaceFilesView />
        </div>

        {/* Drag-resize iframe pointer-capture shield */}
        {isResizing && <div className="absolute inset-0 z-20 cursor-col-resize bg-transparent" />}
      </div>
    </section>
  );
}
