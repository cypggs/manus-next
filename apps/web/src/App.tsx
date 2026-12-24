import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquare, Monitor } from 'lucide-react';
import { WorkspaceProvider, useWorkspace } from './lib/workspaceStore';
import { Sidebar } from './components/sidebar/Sidebar';
import { ChatWorkspace } from './components/chat/ChatWorkspace';
import { ComputerWorkbench } from './components/computer/ComputerWorkbench';
import { ToastContainer } from './components/common/ToastContainer';

const PersonalSpaceDrawer = lazy(() =>
  import('./components/drawers/PersonalSpaceDrawer').then((m) => ({
    default: m.PersonalSpaceDrawer
  }))
);

function WorkbenchShell() {
  const {
    sidebarOpen,
    setSidebarOpen,
    computerOpen,
    computerFullscreen,
    setComputerFullscreen,
    mobilePane,
    setMobilePane,
    personalDrawerTab,
    closePersonalDrawer
  } = useWorkspace();

  const [computerWidth, setComputerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('manus-next-computer-width'));
      if (Number.isFinite(saved) && saved >= 380 && saved <= 1100) return saved;
    } catch {
      // ignore
    }
    return 560;
  });
  const [isResizing, setIsResizing] = useState(false);
  const draggingRef = useRef(false);

  /* Global Escape shortcut */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (personalDrawerTab) {
          closePersonalDrawer();
        } else if (computerFullscreen) {
          setComputerFullscreen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [personalDrawerTab, closePersonalDrawer, computerFullscreen, setComputerFullscreen]);

  /* Smooth drag-resize split divider */
  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    setIsResizing(true);

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return;
      const maxAllowed = Math.max(420, Math.floor(window.innerWidth * 0.66));
      const next = Math.min(maxAllowed, Math.max(380, window.innerWidth - moveEvent.clientX));
      setComputerWidth(next);
    };

    const onMouseUp = () => {
      draggingRef.current = false;
      setIsResizing(false);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('manus-next-computer-width', String(computerWidth));
    } catch {
      // ignore
    }
  }, [computerWidth]);

  return (
    <div className="flex h-[100dvh] w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* Mobile / Narrow Viewport Switcher */}
      <div className="flex h-11 shrink-0 items-center justify-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 lg:hidden">
        <button
          type="button"
          onClick={() => setMobilePane('chat')}
          className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium ${
            mobilePane === 'chat'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)]'
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          对话工作区
        </button>
        <button
          type="button"
          onClick={() => setMobilePane('computer')}
          className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium ${
            mobilePane === 'computer'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)]'
          }`}
        >
          <Monitor className="h-3.5 w-3.5" />
          Manus&apos;s Computer
        </button>
      </div>

      {/* Main 3-Pane Split Workbench */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Desktop Sidebar */}
        {sidebarOpen && !computerFullscreen && (
          <div className="hidden h-full shrink-0 lg:block">
            <Sidebar />
          </div>
        )}

        {/* Mobile Overlay Sidebar */}
        {sidebarOpen && (
          <div
            className="fixed inset-0 z-30 flex bg-black/50 backdrop-blur-[1px] lg:hidden"
            onClick={() => setSidebarOpen(false)}
          >
            <div onClick={(e) => e.stopPropagation()} className="h-full">
              <Sidebar />
            </div>
          </div>
        )}

        {/* Center Chat Workspace */}
        {!computerFullscreen && (
          <div
            className={`min-h-0 min-w-0 flex-1 ${
              mobilePane === 'chat' ? 'flex' : 'hidden lg:flex'
            }`}
          >
            <ChatWorkspace />
          </div>
        )}

        {/* Resizable Split Handle (Desktop only) */}
        {computerOpen && !computerFullscreen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整计算机工作台宽度"
            onMouseDown={startResize}
            className={`group relative hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-transparent transition hover:bg-[var(--accent-brand)]/35 lg:flex ${
              isResizing ? 'bg-[var(--accent-brand)]/45' : ''
            }`}
          >
            <span className="h-8 w-[3px] rounded-full bg-[var(--border-default)] transition group-hover:bg-[var(--accent-brand)]" />
          </div>
        )}

        {/* Right Split-Screen Manus's Computer */}
        {computerFullscreen ? (
          <div className="min-h-0 flex-1">
            <ComputerWorkbench isResizing={false} />
          </div>
        ) : (
          computerOpen && (
            <div
              style={{ width: undefined }}
              className={`min-h-0 shrink-0 ${
                mobilePane === 'computer'
                  ? 'flex w-full lg:w-auto'
                  : 'hidden lg:flex'
              }`}
            >
              <div
                className="h-full w-full lg:w-[var(--computer-w)]"
                style={{ '--computer-w': `${computerWidth}px` } as React.CSSProperties}
              >
                <ComputerWorkbench isResizing={isResizing} />
              </div>
            </div>
          )
        )}
      </div>

      {/* Personal Agent Space Slide-Over Drawer */}
      {personalDrawerTab && (
        <Suspense fallback={null}>
          <PersonalSpaceDrawer />
        </Suspense>
      )}

      {/* Editorial Toast Notifications */}
      <ToastContainer />
    </div>
  );
}

export function App() {
  return (
    <WorkspaceProvider>
      <WorkbenchShell />
    </WorkspaceProvider>
  );
}
