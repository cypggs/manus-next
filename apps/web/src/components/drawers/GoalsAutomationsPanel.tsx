import { useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Clock,
  MessageSquarePlus,
  Plus,
  Target,
  Trash2
} from 'lucide-react';
import { formatRelativeTime } from '../../lib/format';
import { useWorkspace } from '../../lib/workspaceStore';

const CRON_PRESETS = [
  { label: '每天 09:00', value: '0 9 * * *' },
  { label: '工作日 18:00', value: '0 18 * * 1-5' },
  { label: '每小时整点', value: '0 * * * *' },
  { label: '每 30 分钟', value: '*/30 * * * *' }
];

export function GoalsAutomationsPanel() {
  const {
    sessions,
    goals,
    automations,
    createGoal,
    updateGoal,
    deleteGoal,
    createAutomation,
    updateAutomation,
    deleteAutomation,
    pushToast
  } = useWorkspace();

  const [section, setSection] = useState<'goals' | 'automations'>('goals');

  /* Goal form state */
  const [goalTitle, setGoalTitle] = useState('');
  const [goalDesc, setGoalDesc] = useState('');
  const [noteInputs, setNoteInputs] = useState<Record<string, string>>({});
  const [savingGoal, setSavingGoal] = useState(false);

  /* Automation form state */
  const [autoName, setAutoName] = useState('');
  const [autoCron, setAutoCron] = useState('0 9 * * *');
  const [autoPrompt, setAutoPrompt] = useState('');
  const [autoTarget, setAutoTarget] = useState('main');
  const [savingAuto, setSavingAuto] = useState(false);

  const handleCreateGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goalTitle.trim() || savingGoal) return;
    setSavingGoal(true);
    try {
      await createGoal({ title: goalTitle.trim(), description: goalDesc.trim() || undefined });
      setGoalTitle('');
      setGoalDesc('');
    } catch (err) {
      pushToast({
        title: '创建目标失败',
        description: err instanceof Error ? err.message : '请求异常',
        tone: 'danger'
      });
    } finally {
      setSavingGoal(false);
    }
  };

  const handleAddGoalNote = async (goalId: string) => {
    const note = (noteInputs[goalId] ?? '').trim();
    if (!note) return;
    try {
      await updateGoal(goalId, { note });
      setNoteInputs((prev) => ({ ...prev, [goalId]: '' }));
    } catch (err) {
      pushToast({
        title: '添加进展失败',
        description: err instanceof Error ? err.message : '请求异常',
        tone: 'danger'
      });
    }
  };

  const handleCreateAutomation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!autoName.trim() || !autoCron.trim() || !autoPrompt.trim() || savingAuto) return;
    setSavingAuto(true);
    try {
      await createAutomation({
        name: autoName.trim(),
        cronExpression: autoCron.trim(),
        prompt: autoPrompt.trim(),
        targetSessionId: autoTarget
      });
      setAutoName('');
      setAutoPrompt('');
    } catch (err) {
      pushToast({
        title: '创建定时任务失败',
        description: err instanceof Error ? err.message : '请检查 Cron 表达式格式',
        tone: 'danger'
      });
    } finally {
      setSavingAuto(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      {/* Sub-tabs */}
      <div className="flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-1">
        <button
          type="button"
          onClick={() => setSection('goals')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12.5px] font-medium transition ${
            section === 'goals'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <Target className="h-3.5 w-3.5" />
          长期目标 ({goals.length})
        </button>
        <button
          type="button"
          onClick={() => setSection('automations')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12.5px] font-medium transition ${
            section === 'automations'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <Clock className="h-3.5 w-3.5" />
          Cron 定时任务 ({automations.length})
        </button>
      </div>

      {section === 'goals' ? (
        <>
          <form
            onSubmit={(e) => void handleCreateGoal(e)}
            className="shrink-0 space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          >
            <div className="text-[12px] font-semibold text-[var(--ink-primary)]">新建长期目标</div>
            <input
              type="text"
              value={goalTitle}
              onChange={(e) => setGoalTitle(e.target.value)}
              placeholder="目标名称，例如：完成 Manus Next 开源发布与文档体系"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <textarea
              rows={2}
              value={goalDesc}
              onChange={(e) => setGoalDesc(e.target.value)}
              placeholder="补充目标验收标准或里程碑（可选）"
              className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={!goalTitle.trim() || savingGoal}
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--cta-ink)] disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                创建目标
              </button>
            </div>
          </form>

          <div className="thin-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
            {goals.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-[12.5px] text-[var(--ink-muted)]">
                暂无长期目标。设定目标后，主会话智能体会持续跟踪你的阶段进展。
              </div>
            ) : (
              goals.map((goal) => {
                const isDone = goal.status === 'completed';
                return (
                  <div
                    key={goal.id}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void updateGoal(goal.id, { status: isDone ? 'active' : 'completed' })
                        }
                        className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                      >
                        {isDone ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-live)]" />
                        ) : (
                          <Circle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                        )}
                        <div className="min-w-0">
                          <div
                            className={`text-[13.5px] font-semibold ${
                              isDone
                                ? 'text-[var(--ink-muted)] line-through'
                                : 'text-[var(--ink-primary)]'
                            }`}
                          >
                            {goal.title}
                          </div>
                          {goal.description && (
                            <p className="mt-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                              {goal.description}
                            </p>
                          )}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => void deleteGoal(goal.id)}
                        title="删除目标"
                        className="rounded-lg p-1.5 text-[var(--ink-muted)] hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* Progress Notes */}
                    {goal.progressNotes && goal.progressNotes.length > 0 && (
                      <div className="mt-3 space-y-1.5 border-l-2 border-[var(--border-default)] pl-3">
                        {goal.progressNotes.map((n) => (
                          <div key={n.id} className="text-[12px] text-[var(--ink-secondary)]">
                            <span>{n.note}</span>
                            <span className="ml-2 text-[10.5px] text-[var(--ink-muted)]">
                              {formatRelativeTime(n.createdAt)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="mt-3 flex items-center gap-1.5">
                      <input
                        type="text"
                        value={noteInputs[goal.id] ?? ''}
                        onChange={(e) =>
                          setNoteInputs((prev) => ({ ...prev, [goal.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleAddGoalNote(goal.id);
                        }}
                        placeholder="记录一条最新进展笔记…"
                        className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void handleAddGoalNote(goal.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-recessed)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                        记录
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <>
          <form
            onSubmit={(e) => void handleCreateAutomation(e)}
            className="shrink-0 space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
          >
            <div className="text-[12px] font-semibold text-[var(--ink-primary)]">
              创建定时自动化任务（Cron）
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                value={autoName}
                onChange={(e) => setAutoName(e.target.value)}
                placeholder="任务名称，例如：每日 AI 科技早报"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
              <input
                type="text"
                value={autoCron}
                onChange={(e) => setAutoCron(e.target.value)}
                placeholder="Cron 表达式，如 0 9 * * *"
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 font-mono text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => setAutoCron(p.value)}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:text-[var(--ink-primary)]"
                >
                  {p.label}
                </button>
              ))}
            </div>

            <textarea
              rows={2}
              value={autoPrompt}
              onChange={(e) => setAutoPrompt(e.target.value)}
              placeholder="到点后自动下发给智能体的执行指令…"
              className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                <span>执行会话：</span>
                <select
                  value={autoTarget}
                  onChange={(e) => setAutoTarget(e.target.value)}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2 py-1 text-[12px] text-[var(--ink-primary)] focus:outline-none"
                >
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                disabled={!autoName.trim() || !autoCron.trim() || !autoPrompt.trim() || savingAuto}
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--cta-ink)] disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                创建定时任务
              </button>
            </div>
          </form>

          <div className="thin-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
            {automations.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-[12.5px] text-[var(--ink-muted)]">
                暂无定时任务。创建后智能体将按计划自动在共享云电脑中运行并汇报结果。
              </div>
            ) : (
              automations.map((auto) => (
                <div
                  key={auto.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
                          {auto.name}
                        </span>
                        <span className="rounded bg-[var(--bg-recessed)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
                          {auto.cronExpression}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                        {auto.prompt}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                        <span>目标：{auto.targetSessionId}</span>
                        {auto.lastRunAt && (
                          <span>· 上次运行：{formatRelativeTime(auto.lastRunAt)}</span>
                        )}
                        {auto.lastOutcome && <span>· {auto.lastOutcome}</span>}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={auto.enabled}
                        onClick={() =>
                          void updateAutomation(auto.id, { enabled: !auto.enabled })
                        }
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition ${
                          auto.enabled ? 'bg-[var(--accent-live)]' : 'bg-[var(--border-strong)]'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                            auto.enabled ? 'translate-x-[18px]' : 'translate-x-1'
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() => void deleteAutomation(auto.id)}
                        title="删除定时任务"
                        className="rounded-lg p-1.5 text-[var(--ink-muted)] hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
