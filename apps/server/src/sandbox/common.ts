import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ROOT = '/home/user/workspace';
export const MAX_FILE = 64 * 1024 * 1024;

// Only fixed public messages may leave the service. SDK errors can contain request data.
export class PublicError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function publicError(error: unknown) {
  return error instanceof PublicError ? error : new PublicError(502, 'Computer operation failed');
}

export async function savePrivate(file: string, content: string | Buffer) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
  try {
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// Serialize writes/snapshots separately from interactive input. A failure must not
// prevent subsequent operations from starting.
export class Queue {
  private last = Promise.resolve();
  run<T>(task: () => Promise<T>) {
    const result = this.last.then(task);
    this.last = result.then(() => {}, () => {});
    return result;
  }
}
