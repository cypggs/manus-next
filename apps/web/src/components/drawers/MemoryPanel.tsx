import { useMemo, useState } from 'react';
import type { MemoryRecord } from '@manus-next/shared';
import { Pin, Plus, Search, Trash2 } from 'lucide-react';
import { formatRelativeTime } from '../../lib/format';
import { useWorkspace } from '../../lib/workspaceStore';

const CATEGORIES: Array<{ id: MemoryRecord['category'] | 'all'; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'profile', label: '画像 profile' },
  { id: 'preference', label: '偏好 preference' },
  { id: 'project', label: '项目 project' },
  { id: 'fact', label: '事实 fact' },
  { id: 'instruction', label: '指令 instruction' }
];

const CATEGORY_BADGE: Record<MemoryRecord['category'], string> = {
  profile: 'bg-[var(--accent-info-soft)] text-[var(--accent-info)]',
  preference: 'bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]',
  project: 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]',
  fact: 'bg-[var(--bg-active)] text-[var(--ink-secondary)]',
  instruction: 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]'
};

export function MemoryPanel() {
  const { memories, createMemory, toggleMemoryPin, deleteMemory, pushToast } = useWorkspace();
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<MemoryRecord['category'] | 'all'>('all');

  const [newCategory, setNewCategory] = useState<MemoryRecord['category']>('preference');
  const [newContent, setNewContent] = useState('');
  const [newPinned, setNewPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...memories]
      .filter((m) => (categoryFilter === 'all' ? true : m.category === categoryFilter))
      .filter((m) => (q ? m.content.toLowerCase().includes(q) || m.category.includes(q) : true))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0');
      });
  }, [memories, categoryFilter, query]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = newContent.trim();
    if (!content || submitting) return;
    setSubmitting(true);
    try {
      await createMemory({ category: newCategory, content, pinned: newPinned });
      setNewContent('');
      setNewPinned(false);
    } catch (err) {
      pushToast({
        title: '保存记忆失败',
        description: err instanceof Error ? err.message : '请求异常',
        tone: 'danger'
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-4">
      {/* Add Memory Form */}
      <form
        onSubmit={(e) => void handleAdd(e)}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
      >
        <div className="mb-2 text-[12px] font-semibold text-[var(--ink-primary)]">
          写入新的个人长期记忆
        </div>
        <textarea
          rows={2}
          value={newContent}
          onChange={(e) => setNewContent(e.target.value)}
          placeholder="例如：代码仓库首选 TypeScript，报告偏好中文与 Markdown 表格…"
          className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-3 py-2 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
        />
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as MemoryRecord['category'])}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2.5 py-1 text-[12px] text-[var(--ink-primary)] focus:outline-none"
            >
              <option value="profile">画像 profile</option>
              <option value="preference">偏好 preference</option>
              <option value="project">项目 project</option>
              <option value="fact">事实 fact</option>
              <option value="instruction">指令 instruction</option>
            </select>

            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={newPinned}
                onChange={(e) => setNewPinned(e.target.checked)}
                className="accent-[var(--accent-brand)]"
              />
              置顶常驻上下文
            </label>
          </div>

          <button
            type="submit"
            disabled={!newContent.trim() || submitting}
            className="inline-flex items-center gap-1 rounded-xl bg-[var(--cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            添加记忆
          </button>
        </div>
      </form>

      {/* Search & Category Filter */}
      <div className="space-y-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="检索个人记忆内容…"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pr-3 pl-9 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategoryFilter(cat.id)}
              className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                categoryFilter === cat.id
                  ? 'bg-[var(--cta-bg)] text-[var(--cta-ink)]'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* Memory Cards */}
      <div className="thin-scroll min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
        {filtered.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-[12.5px] text-[var(--ink-muted)]">
            {memories.length === 0
              ? '尚无个人记忆。对话中智能体会自动沉淀你的偏好，你也可以随时在上方手动添加。'
              : '没有匹配当前筛选条件的记忆条目。'}
          </div>
        ) : (
          filtered.map((mem) => (
            <div
              key={mem.id}
              className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 transition hover:border-[var(--border-default)]"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] font-medium ${CATEGORY_BADGE[mem.category]}`}
                  >
                    {mem.category}
                  </span>
                  {mem.pinned && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-brand)]">
                      <Pin className="h-2.5 w-2.5" />
                      已置顶
                    </span>
                  )}
                  <span className="text-[11px] text-[var(--ink-muted)]">
                    {formatRelativeTime(mem.updatedAt)}
                  </span>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void toggleMemoryPin(mem)}
                    title={mem.pinned ? '取消置顶' : '置顶此记忆'}
                    className={`rounded-lg p-1.5 transition ${
                      mem.pinned
                        ? 'text-[var(--accent-brand)] hover:bg-[var(--bg-hover)]'
                        : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    <Pin className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteMemory(mem.id)}
                    title="删除记忆"
                    className="rounded-lg p-1.5 text-[var(--ink-muted)] transition hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <p className="mt-2 text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
                {mem.content}
              </p>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
