import { Brain, Clock, Layers, X } from 'lucide-react';
import { type PersonalDrawerTab, useWorkspace } from '../../lib/workspaceStore';
import { GoalsAutomationsPanel } from './GoalsAutomationsPanel';
import { MemoryPanel } from './MemoryPanel';
import { SkillsLibraryPanel } from './SkillsLibraryPanel';

const NAV_TABS: Array<{
  id: PersonalDrawerTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'memory', label: '记忆库 Memory', icon: Brain },
  { id: 'goals', label: '目标与自动化', icon: Clock },
  { id: 'skills', label: '技能与产物库', icon: Layers }
];

export function PersonalSpaceDrawer() {
  const { personalDrawerTab, openPersonalDrawer, closePersonalDrawer } = useWorkspace();

  if (!personalDrawerTab) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/50 backdrop-blur-[2px]"
      onClick={closePersonalDrawer}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="个人智能体能力空间"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-[640px] flex-col border-l border-[var(--border-default)] bg-[var(--bg-canvas)] shadow-[var(--shadow-popover)]"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div>
            <h2 className="text-[15px] font-semibold tracking-tight text-[var(--ink-primary)]">
              个人智能体空间
            </h2>
            <p className="text-[11.5px] text-[var(--ink-muted)]">
              跨主会话与旁聊统一共享的记忆、目标、定时自动化与技能资产
            </p>
          </div>
          <button
            type="button"
            onClick={closePersonalDrawer}
            aria-label="关闭抽屉"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Top Tab Navigation */}
        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-5 py-2">
          {NAV_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = personalDrawerTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openPersonalDrawer(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition ${
                  active
                    ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-hidden p-5">
          {personalDrawerTab === 'memory' && <MemoryPanel />}
          {personalDrawerTab === 'goals' && <GoalsAutomationsPanel />}
          {personalDrawerTab === 'skills' && <SkillsLibraryPanel />}
        </div>
      </div>
    </div>
  );
}
