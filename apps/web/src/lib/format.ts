export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function formatClockTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function shortSandboxId(id?: string | null): string {
  if (!id) return '未分配';
  if (id.length <= 10) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export function getFileExtension(path: string): string {
  const clean = path.split('?')[0] ?? path;
  const base = clean.split('/').pop() ?? '';
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase();
}

export type PreviewFileType = 'html' | 'markdown' | 'image' | 'pdf' | 'code' | 'binary';

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'py',
  'sh',
  'bash',
  'zsh',
  'css',
  'scss',
  'less',
  'yaml',
  'yml',
  'toml',
  'xml',
  'sql',
  'go',
  'rs',
  'java',
  'c',
  'cpp',
  'h',
  'hpp',
  'txt',
  'log',
  'csv',
  'env',
  'ini',
  'dockerfile',
  'makefile'
]);

export function detectPreviewFileType(filePath: string, mimeType?: string): PreviewFileType {
  const ext = getFileExtension(filePath);
  const mime = (mimeType ?? '').toLowerCase();

  if (ext === 'html' || ext === 'htm' || mime.includes('text/html')) return 'html';
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown' || mime.includes('text/markdown')) {
    return 'markdown';
  }
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';
  if (ext === 'pdf' || mime.includes('application/pdf')) return 'pdf';
  if (
    CODE_EXTS.has(ext) ||
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('xml')
  ) {
    return 'code';
  }
  // Treat extensionless known dotfiles or small text names as code
  const base = (filePath.split('/').pop() ?? '').toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === 'license' || base === 'readme') {
    return 'code';
  }
  return 'binary';
}

export function basename(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) || '/' : trimmed;
}

export function dirname(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

export function normalizeWorkspacePath(input: string, root = '/home/user/workspace'): string {
  if (!input || input === '.') return root;
  if (input.startsWith('/')) return input.replace(/\/+$/, '') || '/';
  return `${root.replace(/\/+$/, '')}/${input.replace(/^\/+/, '')}`;
}

export function isLikelyFilePath(ref?: string | null): boolean {
  if (!ref) return false;
  if (ref.startsWith('http://') || ref.startsWith('https://')) return false;
  return ref.startsWith('/home/user/') || ref.startsWith('/tmp/') || ref.startsWith('./');
}
