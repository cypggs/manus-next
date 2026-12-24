import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { Sandbox } from 'e2b';
import express from 'express';
import type { WorkspaceFileEntry } from '@manus-next/shared';
import { MAX_FILE, PublicError, ROOT } from './common.js';

export function workspacePath(input: unknown, directory = false): string {
  if (typeof input === 'string' && input && Buffer.byteLength(input) <= 4096 &&
      !/[\x00-\x1f\\]/.test(input) && !input.split('/').includes('..')) {
    const full = path.posix.resolve(ROOT, input);
    if ((full === ROOT && directory) || full.startsWith(ROOT + '/')) return full;
  }
  throw new PublicError(400, 'Invalid workspace path');
}

export function mime(file: string) {
  // Express 4 uses the same MIME database for sendFile and res.type.
  if (/\.(tsx?|jsx|py|sh|rs|go|toml|log|vue)$/i.test(file)) return 'text/plain';
  const { mime } = express.static as typeof express.static & { mime: { lookup(name: string): string } };
  return mime.lookup(file);
}

// Open each component relative to an already pinned directory. A separate
// realpath check followed by an SDK read would race concurrent shell renames.
// The SDK transports binary data only through private, random staging paths.
const fileScript = String.raw`
import os, stat, json, shutil, errno
from datetime import datetime, timezone

op, rel, tmp, limit = json.loads(os.environ["FILE_REQUEST"])
flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
def directory(parts, create=False):
    fd = os.open('/', flags)
    for name in ['home','user','workspace'] + parts:
        if create:
            try: os.mkdir(name, dir_fd=fd)
            except FileExistsError: pass
        nxt = os.open(name, flags, dir_fd=fd)
        os.close(fd)
        fd = nxt
    return fd

def entries(fd, prefix='', recursive=False):
    for name in os.listdir(fd):
        if '\\' in name or any(ord(c)<32 or 0xd800<=ord(c)<=0xdfff for c in name):
            continue
        try: s = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError: continue
        sub = stat.S_ISDIR(s.st_mode)
        if not sub and not stat.S_ISREG(s.st_mode): continue
        if not recursive:
            yield dict(name=name, isDirectory=sub, sizeBytes=s.st_size,
                       modifiedAt=datetime.fromtimestamp(s.st_mtime,timezone.utc).isoformat())
        elif sub:
            if name in ['.git','node_modules','.venv','__pycache__','.cache']: continue
            child = os.open(name, flags, dir_fd=fd)
            try: yield from entries(child, prefix+name+'/', True)
            finally: os.close(child)
        elif s.st_nlink == 1 and s.st_size <= limit and not name.startswith('.upload-'):
            yield [prefix+name, str(s.st_ctime_ns)+':'+str(s.st_size)]

def perform():
    parts = rel.split('/') if rel else []
    if op in ['list','scan']:
        return list(entries(directory(parts), recursive=op=='scan'))
    name = parts.pop()
    parent = directory(parts, op=='write')
    try: s = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        if op=='read': raise
    else:
        if not stat.S_ISREG(s.st_mode): return {'error':400}
    if op=='write':
        # Atomic replace never follows a target symlink or truncates a hard link.
        scratch = '.upload-' + os.urandom(16).hex()
        fd = os.open(scratch, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd,'wb') as dst, open(tmp,'rb') as src:
                shutil.copyfileobj(src,dst)
            os.replace(scratch,name,src_dir_fd=parent,dst_dir_fd=parent)
        finally:
            try: os.unlink(scratch,dir_fd=parent)
            except FileNotFoundError: pass
    else:
        fd = os.open(name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK, dir_fd=parent)
        s = os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or s.st_nlink!=1: return {'error':400}
        if s.st_size>limit: return {'error':413}
        with os.fdopen(fd,'rb') as src, open(tmp,'xb') as dst:
            remaining = limit + 1
            while remaining:
                chunk = src.read(min(remaining, 1024*1024))
                if not chunk: break
                remaining -= len(chunk)
                dst.write(chunk)
            if not remaining: return {'error':413}
    return {}
os.umask(0o077)
try: print(json.dumps(perform()))
except FileNotFoundError: print('{"error":404}')
except OSError as e:
    if e.errno not in (errno.ELOOP,errno.ENOTDIR,errno.EACCES,errno.ENAMETOOLONG): raise
    print('{"error":400}')
`;

async function operate(box: Sandbox, op: 'read' | 'write' | 'list' | 'scan', file: string, tmp = '') {
  const result = await box.commands.run("python3 -I - <<'PY'\n" + fileScript + '\nPY', {
    envs: { FILE_REQUEST: JSON.stringify([op, path.posix.relative(ROOT, file), tmp, MAX_FILE]) },
    timeoutMs: 30_000
  });
  const data = JSON.parse(result.stdout);
  if (data.error === 404) throw new PublicError(404, 'File not found');
  if (data.error === 413) throw new PublicError(413, 'File too large');
  if (data.error) throw new PublicError(400, 'Unsupported workspace path');
  return data;
}

export async function list(box: Sandbox, directory: string): Promise<WorkspaceFileEntry[]> {
  const data: WorkspaceFileEntry[] = await operate(box, 'list', directory);
  return data.map(({ name, isDirectory, sizeBytes, modifiedAt }) => ({
    name, path: workspacePath(directory + '/' + name), isDirectory, sizeBytes, modifiedAt
  })).sort((a,b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
}

export async function scan(box: Sandbox): Promise<Map<string, string>> {
  const data: [string, string][] = await operate(box, 'scan', ROOT);
  return new Map(data.map(([name, stamp]) => [workspacePath(name), stamp]));
}

export async function put(box: Sandbox, file: string, content: Buffer) {
  if (content.length > MAX_FILE) throw new PublicError(413, 'File too large');
  const tmp = '/tmp/' + randomUUID();
  try {
    await box.files.write(tmp, content);
    await operate(box, 'write', file, tmp);
  } finally {
    await box.files.remove(tmp).catch(() => {});
  }
}

export async function withFile<T>(box: Sandbox, file: string, read: (tmp: string) => Promise<T>) {
  const tmp = '/tmp/' + randomUUID();
  try {
    await operate(box, 'read', file, tmp);
    return await read(tmp);
  } finally {
    await box.files.remove(tmp).catch(() => {});
  }
}

export async function bytes(box: Sandbox, file: string) {
  return withFile(box, file, async tmp => Buffer.from(await box.files.read(tmp, { format: 'bytes' })));
}

export async function stream(box: Sandbox, file: string, send: (source: Readable) => Promise<void>) {
  await withFile(box, file, async tmp => {
    const source = await box.files.read(tmp, { format: 'stream' });
    await send(Readable.fromWeb(source as ReadableStream<Uint8Array>));
  });
}
