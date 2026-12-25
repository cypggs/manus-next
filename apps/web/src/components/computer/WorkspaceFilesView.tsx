import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArtifactRecord, WorkspaceFileEntry } from '@manus-next/shared';
import {
  ArrowUp,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Layers,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Upload
} from 'lucide-react';
import { api } from '../../lib/api';
import {
  basename,
  detectPreviewFileType,
  dirname,
  formatBytes,
  formatRelativeTime
} from '../../lib/format';
import { useWorkspace } from '../../lib/workspaceStore';
import { MarkdownContent } from '../chat/MarkdownContent';

type SubView = 'explorer' | 'artifacts';
type PreviewMode = 'preview' | 'source' | 'edit';

export function WorkspaceFilesView() {
  const {
    sandbox,
    computerTab,
    selectedFilePath,
    setSelectedFilePath,
    filesRefreshNonce,
    bumpFilesRefresh,
    allArtifacts,
    activeArtifacts,
    pushToast
  } = useWorkspace();

  const workspaceRoot = sandbox.workspaceRoot || '/home/user/workspace';
  const [subView, setSubView] = useState<SubView>('explorer');
  const [currentDir, setCurrentDir] = useState<string>(workspaceRoot);
  const [entries, setEntries] = useState<WorkspaceFileEntry[]>([]);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [fileContent, setFileContent] = useState<string>('');
  const [fileMime, setFileMime] = useState<string>('');
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<PreviewMode>('preview');
  const [editDraft, setEditDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [iframeNonce, setIframeNonce] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /* Merge session + global artifacts cleanly */
  const mergedArtifacts = useMemo<ArtifactRecord[]>(() => {
    const map = new Map<string, ArtifactRecord>();
    for (const a of [...activeArtifacts, ...allArtifacts]) {
      if (!map.has(a.id)) map.set(a.id, a);
    }
    return Array.from(map.values()).sort(
      (a, b) => Date.parse(b.createdAt || '0') - Date.parse(a.createdAt || '0')
    );
  }, [activeArtifacts, allArtifacts]);

  const loadDirectory = useCallback(async (dirPath: string) => {
    setDirLoading(true);
    setDirError(null);
    try {
      const res = await api.listFiles(dirPath);
      const sorted = [...(res.entries ?? [])].sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      setCurrentDir(res.path || dirPath);
      setEntries(sorted);
    } catch (err) {
      setEntries([]);
      setDirError(err instanceof Error ? err.message : '无法读取目录（请先唤醒共享沙箱）');
    } finally {
      setDirLoading(false);
    }
  }, []);

  useEffect(() => {
    // The workbench mounts this view even on the default replay tab.
    if (computerTab === 'files') void loadDirectory(currentDir);
  }, [computerTab, currentDir, filesRefreshNonce, loadDirectory]);

  /* Load selected file when selectedFilePath changes */
  useEffect(() => {
    if (!selectedFilePath) {
      setFileContent('');
      setFileMime('');
      setFileError(null);
      return;
    }

    const parent = dirname(selectedFilePath);
    if (parent.startsWith('/home/user')) {
      setCurrentDir(parent);
    }

    const kind = detectPreviewFileType(selectedFilePath);
    setPreviewMode(kind === 'html' || kind === 'markdown' || kind === 'image' || kind === 'pdf' ? 'preview' : 'source');
    setIframeNonce((n) => n + 1);

    if (kind === 'image' || kind === 'pdf' || kind === 'binary') {
      setFileContent('');
      setFileMime('');
      setFileError(null);
      setFileLoading(false);
      return;
    }

    let cancelled = false;
    setFileLoading(true);
    setFileError(null);
    api
      .readFileContent(selectedFilePath)
      .then((res) => {
        if (cancelled) return;
        setFileContent(res.content ?? '');
        setEditDraft(res.content ?? '');
        setFileMime(res.mimeType ?? '');
      })
      .catch((err) => {
        if (cancelled) return;
        setFileError(err instanceof Error ? err.message : '读取文件内容失败');
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedFilePath, filesRefreshNonce]);

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      let lastPath: string | null = null;
      for (const f of Array.from(files)) {
        const res = await api.uploadFile(f, currentDir);
        lastPath = res.path;
      }
      bumpFilesRefresh();
      if (lastPath) setSelectedFilePath(lastPath);
      pushToast({
        title: `已上传 ${files.length} 个文件`,
        description: currentDir,
        tone: 'success'
      });
    } catch (err) {
      pushToast({
        title: '上传文件失败',
        description: err instanceof Error ? err.message : '请确认沙箱已就绪',
        tone: 'danger'
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSaveFile = async () => {
    if (!selectedFilePath || saving) return;
    setSaving(true);
    try {
      await api.writeFileContent(selectedFilePath, editDraft);
      setFileContent(editDraft);
      setIframeNonce((n) => n + 1);
      pushToast({
        title: '已保存至共享沙箱',
        description: selectedFilePath,
        tone: 'success'
      });
    } catch (err) {
      pushToast({
        title: '保存失败',
        description: err instanceof Error ? err.message : '写入错误',
        tone: 'danger'
      });
    } finally {
      setSaving(false);
    }
  };

  const breadcrumbs = useMemo(() => {
    const parts = currentDir.split('/').filter(Boolean);
    const items: Array<{ label: string; path: string }> = [];
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [currentDir]);

  const previewKind = selectedFilePath
    ? detectPreviewFileType(selectedFilePath, fileMime)
    : null;
  const rawUrl = selectedFilePath ? api.getRawFileUrl(selectedFilePath, iframeNonce) : '';

  const renderEntryIcon = (entry: WorkspaceFileEntry) => {
    if (entry.isDirectory) return <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-steer)]" />;
    const kind = detectPreviewFileType(entry.path);
    if (kind === 'image') return <FileImage className="h-3.5 w-3.5 shrink-0 text-[var(--accent-live)]" />;
    if (kind === 'html' || kind === 'code') {
      return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-brand)]" />;
    }
    if (kind === 'markdown') return <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent-info)]" />;
    return <File className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />;
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-2">
        <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-0.5">
          <button
            type="button"
            onClick={() => setSubView('explorer')}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition ${
              subView === 'explorer'
                ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <FolderOpen className="h-3 w-3" />
            共享工作区
          </button>
          <button
            type="button"
            onClick={() => setSubView('artifacts')}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition ${
              subView === 'artifacts'
                ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <Layers className="h-3 w-3" />
            产物 ({mergedArtifacts.length})
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => void handleUpload(e.target.files)}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            {uploading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Upload className="h-3 w-3" />
            )}
            上传
          </button>
          <button
            type="button"
            onClick={() => void loadDirectory(currentDir)}
            title="刷新目录"
            className="inline-flex items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw className={`h-3 w-3 ${dirLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Split Master-Detail Area */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* Left List: Directory Tree OR Artifacts List */}
        <div className="flex max-h-[38%] min-h-[150px] shrink-0 flex-col border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/65 lg:max-h-none lg:w-[232px] lg:border-r lg:border-b-0">
          {subView === 'explorer' ? (
            <>
              {/* Breadcrumb Bar */}
              <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--ink-muted)]">
                {currentDir !== '/' && (
                  <button
                    type="button"
                    onClick={() => setCurrentDir(dirname(currentDir))}
                    title="返回上级目录"
                    className="mr-1 rounded p-0.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                )}
                {breadcrumbs.map((bc, idx) => (
                  <span key={bc.path} className="inline-flex shrink-0 items-center">
                    {idx > 0 && <span className="mx-0.5 opacity-45">/</span>}
                    <button
                      type="button"
                      onClick={() => setCurrentDir(bc.path)}
                      className={`rounded px-1 py-0.5 transition hover:bg-[var(--bg-hover)] ${
                        idx === breadcrumbs.length - 1
                          ? 'font-semibold text-[var(--ink-primary)]'
                          : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      {bc.label}
                    </button>
                  </span>
                ))}
              </div>

              {/* Entries */}
              <div className="thin-scroll flex-1 space-y-0.5 overflow-y-auto p-1.5">
                {dirError ? (
                  <div className="p-3 text-[11.5px] leading-relaxed text-[var(--ink-muted)]">
                    {dirError}
                  </div>
                ) : entries.length === 0 && !dirLoading ? (
                  <div className="p-3 text-center text-[11.5px] text-[var(--ink-muted)]">
                    此目录暂无文件
                  </div>
                ) : (
                  entries.map((entry) => {
                    const isSelected = selectedFilePath === entry.path;
                    return (
                      <button
                        key={entry.path}
                        type="button"
                        onClick={() => {
                          if (entry.isDirectory) {
                            setCurrentDir(entry.path);
                          } else {
                            setSelectedFilePath(entry.path);
                          }
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition ${
                          isSelected
                            ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {renderEntryIcon(entry)}
                          <span className="truncate font-mono text-[11.5px]">{entry.name}</span>
                        </span>
                        {!entry.isDirectory && (
                          <span className="shrink-0 font-mono text-[10px] text-[var(--ink-muted)]">
                            {formatBytes(entry.sizeBytes)}
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <div className="thin-scroll flex-1 space-y-1 overflow-y-auto p-2">
              {mergedArtifacts.length === 0 ? (
                <div className="p-4 text-center text-[11.5px] leading-relaxed text-[var(--ink-muted)]">
                  智能体生成网页、报告、图表或代码产物后会自动登记于此。
                </div>
              ) : (
                mergedArtifacts.map((art) => {
                  const isSelected = selectedFilePath === art.sandboxPath;
                  return (
                    <button
                      key={art.id}
                      type="button"
                      onClick={() => setSelectedFilePath(art.sandboxPath)}
                      className={`w-full rounded-xl border p-2.5 text-left transition ${
                        isSelected
                          ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)]/45'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[12px] font-semibold text-[var(--ink-primary)]">
                          {art.title}
                        </span>
                        <span className="shrink-0 rounded bg-[var(--bg-recessed)] px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-[var(--ink-muted)]">
                          {art.kind}
                        </span>
                      </div>
                      <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--ink-muted)]">
                        {art.sandboxPath}
                      </div>
                      <div className="mt-1 text-[10px] text-[var(--ink-muted)]">
                        {formatRelativeTime(art.createdAt)}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Right File & Artifact Previewer */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
          {!selectedFilePath ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <FileCode2 className="h-8 w-8 text-[var(--ink-muted)]/60" />
              <div className="mt-3 text-[13.5px] font-medium text-[var(--ink-primary)]">
                选择左侧文件或产物即可实时预览
              </div>
              <p className="mt-1 max-w-[300px] text-[12px] text-[var(--ink-muted)]">
                支持 HTML 沙盒运行预览、Markdown 排版渲染、图片/PDF 查看、源码编辑保存与一键下载。
              </p>
            </div>
          ) : (
            <>
              {/* File Preview Header */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-[12px] font-semibold text-[var(--ink-primary)]">
                    {basename(selectedFilePath)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(selectedFilePath);
                      setCopiedPath(true);
                      window.setTimeout(() => setCopiedPath(false), 1400);
                    }}
                    title={`复制路径：${selectedFilePath}`}
                    className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    {copiedPath ? (
                      <Check className="h-3 w-3 text-[var(--accent-live)]" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  {(previewKind === 'html' || previewKind === 'markdown') && (
                    <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setPreviewMode('preview')}
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium ${
                          previewMode === 'preview'
                            ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        <Eye className="h-3 w-3" />
                        预览
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewMode('source')}
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium ${
                          previewMode === 'source'
                            ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        <Code2 className="h-3 w-3" />
                        源码
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditDraft(fileContent);
                          setPreviewMode('edit');
                        }}
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium ${
                          previewMode === 'edit'
                            ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        <Pencil className="h-3 w-3" />
                        编辑
                      </button>
                    </div>
                  )}

                  {previewKind === 'code' && (
                    <button
                      type="button"
                      onClick={() => {
                        if (previewMode === 'edit') {
                          setPreviewMode('source');
                        } else {
                          setEditDraft(fileContent);
                          setPreviewMode('edit');
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    >
                      <Pencil className="h-3 w-3" />
                      {previewMode === 'edit' ? '只读' : '编辑'}
                    </button>
                  )}

                  {previewMode === 'edit' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSaveFile()}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--cta-ink)] disabled:opacity-50"
                    >
                      <Save className="h-3 w-3" />
                      {saving ? '保存中' : '保存'}
                    </button>
                  )}

                  <a
                    href={rawUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="在新标签页打开"
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </a>

                  <a
                    href={rawUrl}
                    download={basename(selectedFilePath)}
                    title="下载文件"
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
                  >
                    <Download className="h-3 w-3" />
                    下载
                  </a>
                </div>
              </div>

              {/* Preview Body */}
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {fileLoading ? (
                  <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-[var(--ink-muted)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在读取文件内容…
                  </div>
                ) : fileError ? (
                  <div className="p-6 text-[12.5px] text-[var(--accent-danger)]">{fileError}</div>
                ) : previewMode === 'edit' ? (
                  <textarea
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault();
                        void handleSaveFile();
                      }
                    }}
                    spellCheck={false}
                    className="thin-scroll h-full w-full resize-none bg-[var(--code-bg)] p-4 font-mono text-[12.5px] leading-relaxed text-[var(--ink-primary)] focus:outline-none"
                  />
                ) : previewKind === 'html' && previewMode === 'preview' ? (
                  <iframe
                    key={`html-preview-${selectedFilePath}-${iframeNonce}`}
                    src={rawUrl}
                    title={`HTML Preview: ${basename(selectedFilePath)}`}
                    sandbox="allow-scripts allow-forms allow-popups allow-downloads"
                    className="h-full w-full border-0 bg-white"
                  />
                ) : previewKind === 'markdown' && previewMode === 'preview' ? (
                  <div className="thin-scroll h-full overflow-y-auto p-6">
                    <MarkdownContent content={fileContent} />
                  </div>
                ) : previewKind === 'image' ? (
                  <div className="checkerboard-bg flex h-full items-center justify-center overflow-auto p-4">
                    <img
                      src={rawUrl}
                      alt={basename(selectedFilePath)}
                      className="max-h-full max-w-full rounded-lg border border-[var(--border-subtle)] object-contain shadow-lg"
                    />
                  </div>
                ) : previewKind === 'pdf' ? (
                  <iframe
                    src={rawUrl}
                    title={basename(selectedFilePath)}
                    className="h-full w-full border-0 bg-white"
                  />
                ) : previewKind === 'binary' ? (
                  <div className="flex h-full flex-col items-center justify-center p-8 text-center">
                    <File className="h-9 w-9 text-[var(--ink-muted)]" />
                    <div className="mt-3 text-[13.5px] font-medium text-[var(--ink-primary)]">
                      {basename(selectedFilePath)}
                    </div>
                    <p className="mt-1 text-[12px] text-[var(--ink-muted)]">
                      该二进制文件不支持文本预览，请直接下载查看。
                    </p>
                    <a
                      href={rawUrl}
                      download={basename(selectedFilePath)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--cta-bg)] px-4 py-2 text-[12.5px] font-semibold text-[var(--cta-ink)]"
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载文件
                    </a>
                  </div>
                ) : (
                  <div className="thin-scroll h-full overflow-auto bg-[var(--code-bg)] p-4 font-mono text-[12px] leading-relaxed text-[var(--ink-primary)]">
                    <table className="w-full border-collapse">
                      <tbody>
                        {fileContent.split('\n').map((line, i) => (
                          <tr key={i} className="hover:bg-[var(--bg-hover)]">
                            <td className="w-10 pr-3 text-right align-top text-[11px] text-[var(--ink-muted)] select-none">
                              {i + 1}
                            </td>
                            <td className="whitespace-pre-wrap break-all">{line || ' '}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
