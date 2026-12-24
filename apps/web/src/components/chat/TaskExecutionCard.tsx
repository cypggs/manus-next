import { useState } from 'react';
import type { TaskPlanStep, TaskRunRecord, ToolActionFrame, ToolCategory } from '@manus-next/shared';
import {
  AlertCircle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Compass,
  ExternalLink,
  FileCode2,
  FolderOutput,
  Globe,
  ListChecks,
  Loader2,
  Monitor,
  Radio,
  SquareSlash,
  Terminal,
  XCircle
} from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';
import { isLikelyFilePath } from '../../lib/format';

const CATEGORY_META: Record<
  ToolCategory,
  { label: string; icon: React.ComponentType<{ className?: string }> }
> = {
  bash: { label: '终端执行', icon: Terminal },
  file: { label: '文件操作', icon: FileCode2 },
  browser: { label: '浏览网页', icon: Globe },
  desktop: { label: '桌面操控', icon: Monitor },
  plan: { label: '任务规划', icon: ListChecks },
  memory: { label: '记忆同步', icon: Brain },
  artifact: { label: '产物交付', icon: FolderOutput }
};

function PlanStepIcon({ status }: { status: TaskPlanStep['status'] }) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-live)]" />;
    case 'in_progress':
      return <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent-steer)]" />;
    case 'failed':
      return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-danger)]" />;
    case 'skipped':
      return <SquareSlash className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />;
    default:
      return <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]/60" />;
  }
}

export function TaskExecutionCard({ task }: { task: TaskRunRecord }) {
  const { selectedActionId, selectActionFrame, openFileInComputer } = useWorkspace();
  const isRunning = task.status === 'running' || task.status === 'queued';
  const [expanded, setExpanded] = useState(true);
  const [showAllActions, setShowAllActions] = useState(true);

  const totalSteps = task.planSteps?.length ?? 0;
  const completedSteps =
    task.planSteps?.filter((s) => s.status === 'completed' || s.status === 'skipped').length ?? 0;
  const progressPercent =
    totalSteps > 0
      ? Math.round((completedSteps / totalSteps) * 100)
      : task.status === 'completed'
        ? 100
        : isRunning
          ? 24
          : 0;

  const actions = task.actions ?? [];
  const visibleActions = showAllActions ? actions : actions.slice(-4);

  const statusBadge = (() => {
    switch (task.status) {
      case 'running':
      case 'queued':
        return {
          text: task.status === 'queued' ? '准备中' : '执行中',
          cls: 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]',
          icon: <Loader2 className="h-3 w-3 animate-spin" />
        };
      case 'completed':
        return {
          text: '已完成',
          cls: 'bg-[var(--bg-hover)] text-[var(--ink-secondary)]',
          icon: <Check className="h-3 w-3 text-[var(--accent-live)]" />
        };
      case 'cancelled':
        return {
          text: '已停止',
          cls: 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]',
          icon: <AlertCircle className="h-3 w-3" />
        };
      case 'failed':
        return {
          text: '执行异常',
          cls: 'bg-[var(--accent-danger-soft)] text-[var(--accent-danger)]',
          icon: <XCircle className="h-3 w-3" />
        };
    }
  })();

  const handleActionClick = (action: ToolActionFrame) => {
    if (action.category === 'artifact' && isLikelyFilePath(action.targetRef)) {
      openFileInComputer(action.targetRef!);
      return;
    }
    selectActionFrame(action);
  };

  return (
    <div className="pl-10">
      <div
        className={`overflow-hidden rounded-2xl border bg-[var(--bg-surface)] shadow-[var(--shadow-card)] transition ${
          isRunning
            ? 'border-[var(--border-strong)]'
            : 'border-[var(--border-subtle)]'
        }`}
      >
        {/* Header bar */}
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-[var(--bg-hover)]/60"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="text-[var(--ink-muted)]">
              {expanded ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronRight className="h-4 w-4" />
              )}
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--ink-primary)]">
                  {task.goal || '共享电脑执行任务'}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                {totalSteps > 0 && (
                  <span className="font-mono">
                    步骤 {completedSteps}/{totalSteps}
                  </span>
                )}
                <span>·</span>
                <span className="font-mono">{actions.length} 个动作帧</span>
                {task.steerHistory && task.steerHistory.length > 0 && (
                  <>
                    <span>·</span>
                    <span className="text-[var(--accent-steer)]">
                      {task.steerHistory.length} 次中途纠偏
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${statusBadge.cls}`}
          >
            {statusBadge.icon}
            {statusBadge.text}
          </span>
        </button>

        {/* Sleek hairline progress bar */}
        <div className="h-[2px] w-full bg-[var(--border-subtle)]">
          <div
            className={`h-full transition-all duration-500 ${
              task.status === 'failed'
                ? 'bg-[var(--accent-danger)]'
                : task.status === 'cancelled'
                  ? 'bg-[var(--accent-steer)]'
                  : 'bg-[var(--accent-live)]'
            }`}
            style={{ width: `${Math.max(4, progressPercent)}%` }}
          />
        </div>

        {expanded && (
          <div className="space-y-3.5 px-4 py-3.5">
            {/* Mid-run steer history strip */}
            {task.steerHistory && task.steerHistory.length > 0 && (
              <div className="space-y-1.5 rounded-xl border border-[var(--accent-steer)]/25 bg-[var(--accent-steer-soft)] px-3 py-2">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--accent-steer)]">
                  <Radio className="h-3 w-3" />
                  中途插话已实时同步至执行计划
                </div>
                {task.steerHistory.map((directive, idx) => (
                  <div
                    key={`${task.id}-steer-${idx}`}
                    className="text-[12px] leading-snug text-[var(--ink-primary)]"
                  >
                    “{directive}”
                  </div>
                ))}
              </div>
            )}

            {/* Structured Todo / Plan Steps */}
            {task.planSteps && task.planSteps.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--ink-muted)]">
                  <span className="inline-flex items-center gap-1">
                    <Compass className="h-3 w-3" />
                    执行清单
                  </span>
                  <span className="font-mono">
                    {completedSteps}/{totalSteps}
                  </span>
                </div>
                <div className="space-y-1">
                  {task.planSteps.map((step) => (
                    <div
                      key={step.id}
                      className={`flex items-start gap-2 rounded-lg px-2 py-1 text-[12.5px] ${
                        step.status === 'in_progress'
                          ? 'bg-[var(--bg-hover)] text-[var(--ink-primary)]'
                          : step.status === 'completed'
                            ? 'text-[var(--ink-secondary)]'
                            : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      <PlanStepIcon status={step.status} />
                      <div className="min-w-0 flex-1">
                        <div className={step.status === 'completed' ? 'line-through decoration-[var(--border-strong)]' : 'font-medium'}>
                          {step.title}
                        </div>
                        {step.summary && (
                          <div className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                            {step.summary}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Tool Action Pills — click any pill to sync Manus's Computer */}
            {actions.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                  <span>计算机动作轨迹（点击任意步联动右侧画面）</span>
                  {actions.length > 4 && (
                    <button
                      type="button"
                      onClick={() => setShowAllActions((v) => !v)}
                      className="text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    >
                      {showAllActions ? '收起早期步骤' : `展开全部 ${actions.length} 步`}
                    </button>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  {visibleActions.map((action) => {
                    const meta = CATEGORY_META[action.category] ?? CATEGORY_META.bash;
                    const Icon = meta.icon;
                    const isSelected = selectedActionId === action.id;
                    const canOpenFile = isLikelyFilePath(action.targetRef);

                    return (
                      <div
                        key={action.id}
                        className={`group/pill flex items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition ${
                          isSelected
                            ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)]/50'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-recessed)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleActionClick(action)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]">
                            {action.status === 'running' ? (
                              <Loader2 className="h-3 w-3 animate-spin text-[var(--accent-steer)]" />
                            ) : action.status === 'failed' ? (
                              <XCircle className="h-3 w-3 text-[var(--accent-danger)]" />
                            ) : (
                              <Icon className="h-3 w-3" />
                            )}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-[2px] text-[10px] font-medium text-[var(--ink-secondary)]">
                                {meta.label}
                              </span>
                              <span className="truncate text-[12px] font-medium text-[var(--ink-primary)]">
                                {action.label}
                              </span>
                            </div>
                            {(action.inputPreview || action.targetRef) && (
                              <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--ink-muted)]">
                                {action.inputPreview || action.targetRef}
                              </div>
                            )}
                          </div>
                        </button>

                        {canOpenFile && action.targetRef && (
                          <button
                            type="button"
                            onClick={() => openFileInComputer(action.targetRef!)}
                            title={`在工作区打开 ${action.targetRef}`}
                            className="shrink-0 rounded-md p-1 text-[var(--ink-muted)] opacity-70 transition hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] hover:opacity-100"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Error notice */}
            {task.error && (
              <div className="rounded-xl border border-[var(--accent-danger)]/30 bg-[var(--accent-danger-soft)] px-3 py-2 text-[12px] text-[var(--accent-danger)]">
                {task.error}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
