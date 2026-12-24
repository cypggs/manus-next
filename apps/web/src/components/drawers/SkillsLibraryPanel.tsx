import { useMemo, useState } from 'react';
import type { SkillSummary } from '@manus-next/shared';
import {
  ArrowUpRight,
  Download,
  Eye,
  FileCode2,
  Layers,
  Search,
  Sparkles
} from 'lucide-react';
import { api } from '../../lib/api';
import { formatRelativeTime } from '../../lib/format';
import { useWorkspace } from '../../lib/workspaceStore';

const SKILL_CATEGORIES: Array<{ id: SkillSummary['category'] | 'all'; label: string }> = [
  { id: 'all', label: '全部技能' },
  { id: 'local', label: '本地沙箱 local' },
  { id: 'hybrid', label: '混合 hybrid' },
  { id: 'external', label: '外部 external' },
  { id: 'guide', label: '指南 guide' }
];

export function SkillsLibraryPanel() {
  const { skills, allArtifacts, prefillComposer, openFileInComputer } = useWorkspace();
  const [section, setSection] = useState<'skills' | 'artifacts'>('skills');
  const [query, setQuery] = useState('');
  const [catFilter, setCatFilter] = useState<SkillSummary['category'] | 'all'>('all');

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills
      .filter((s) => (catFilter === 'all' ? true : s.category === catFilter))
      .filter((s) => {
        if (!q) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.slug.toLowerCase().includes(q) ||
          s.triggers.some((t) => t.toLowerCase().includes(q))
        );
      });
  }, [skills, catFilter, query]);

  const filteredArtifacts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allArtifacts.filter((a) =>
      q
        ? a.title.toLowerCase().includes(q) ||
          a.sandboxPath.toLowerCase().includes(q) ||
          a.kind.toLowerCase().includes(q)
        : true
    );
  }, [allArtifacts, query]);

  return (
    <div className="flex h-full flex-col gap-4">
      {/* Sub-tabs */}
      <div className="flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-1">
        <button
          type="button"
          onClick={() => setSection('skills')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12.5px] font-medium transition ${
            section === 'skills'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          内置技能库 ({skills.length})
        </button>
        <button
          type="button"
          onClick={() => setSection('artifacts')}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12.5px] font-medium transition ${
            section === 'artifacts'
              ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
              : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <Layers className="h-3.5 w-3.5" />
          全会话产物库 ({allArtifacts.length})
        </button>
      </div>

      {/* Search */}
      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            section === 'skills'
              ? '搜索技能名称、描述或触发关键词…'
              : '搜索产物标题、路径或类型…'
          }
          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pr-3 pl-9 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
        />
      </div>

      {section === 'skills' ? (
        <>
          <div className="flex shrink-0 flex-wrap gap-1.5">
            {SKILL_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCatFilter(c.id)}
                className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                  catFilter === c.id
                    ? 'bg-[var(--cta-bg)] text-[var(--cta-ink)]'
                    : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="thin-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
            {filteredSkills.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-[12.5px] text-[var(--ink-muted)]">
                未找到匹配的技能卡片。
              </div>
            ) : (
              filteredSkills.map((skill) => (
                <div
                  key={skill.slug}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 transition hover:border-[var(--border-default)]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
                          {skill.name}
                        </span>
                        <span className="rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-muted)]">
                          {skill.category}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--ink-muted)]">
                        {skill.sandboxPath}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        prefillComposer(
                          `请使用沙箱内置技能「${skill.name}」（${skill.sandboxPath}）帮我完成以下任务：`
                        )
                      }
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--cta-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--cta-ink)] transition hover:bg-[var(--cta-bg-hover)]"
                    >
                      填入对话
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>

                  <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                    {skill.description}
                  </p>

                  {skill.triggers && skill.triggers.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {skill.triggers.slice(0, 8).map((t) => (
                        <span
                          key={t}
                          className="rounded-md bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--ink-muted)]"
                        >
                          {t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      ) : (
        <div className="thin-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-1">
          {filteredArtifacts.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] py-12 text-center text-[12.5px] text-[var(--ink-muted)]">
              暂无已生成的产物。主会话和旁聊创建的所有 HTML、报告、代码与图表都会汇集于此。
            </div>
          ) : (
            filteredArtifacts.map((art) => {
              const downloadUrl = art.downloadUrl || api.getRawFileUrl(art.sandboxPath);
              return (
                <div
                  key={art.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 transition hover:border-[var(--border-default)]"
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] text-[var(--accent-brand)]">
                      <FileCode2 className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-semibold text-[var(--ink-primary)]">
                          {art.title}
                        </span>
                        <span className="shrink-0 rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--ink-muted)]">
                          {art.kind}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--ink-muted)]">
                        {art.sandboxPath}
                      </div>
                      <div className="mt-0.5 text-[10.5px] text-[var(--ink-muted)]">
                        会话 {art.sessionId} · {formatRelativeTime(art.createdAt)}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openFileInComputer(art.sandboxPath)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--cta-bg)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--cta-ink)]"
                    >
                      <Eye className="h-3 w-3" />
                      预览
                    </button>
                    <a
                      href={downloadUrl}
                      download
                      title="下载产物"
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-1.5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
