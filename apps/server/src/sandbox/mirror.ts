import { mkdir, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Sandbox } from 'e2b';
import { Queue, ROOT, savePrivate } from './common.js';
import { bytes, put, scan, workspacePath } from './files.js';

export class Mirror {
  private readonly queue = new Queue();
  private readonly root: string;
  private stamps?: Map<string, string>;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, 'workspace-mirror');
  }

  private local(file: string) {
    // Never join a guest-provided absolute path to a host directory directly.
    return path.join(this.root, path.posix.relative(ROOT, workspacePath(file)));
  }

  private async inventory() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const paths = new Map<string, string>();
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const next = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(next);
        else if (entry.isFile()) paths.set(workspacePath(path.relative(this.root, next)), '');
        else throw new Error('Invalid mirror entry');
      }
    };
    await walk(this.root);
    return paths;
  }

  restore(box: Sandbox) {
    return this.queue.run(async () => {
      this.stamps = await this.inventory();
      for (const file of this.stamps.keys()) await put(box, file, await readFile(this.local(file)));
    });
  }

  write(box: Sandbox, file: string, content: Buffer) {
    return this.queue.run(async () => {
      await put(box, file, content);
      await savePrivate(this.local(file), content);
      this.stamps?.set(file, '');
    });
  }

  sync(box: Sandbox) {
    return this.queue.run(async () => {
      const previous = this.stamps ??= await this.inventory();
      const next = await scan(box);
      // Prune deleted paths only following a successful, complete scan.
      for (const file of previous.keys()) {
        if (next.has(file)) continue;
        const local = this.local(file);
        await unlink(local).catch(error => { if (error.code !== 'ENOENT') throw error; });
        previous.delete(file);
        for (let dir = path.dirname(local); dir !== this.root; dir = path.dirname(dir)) {
          try { await rmdir(dir); } catch { break; }
        }
      }
      let incomplete = false;
      for (const [file, stamp] of next) {
        if (previous.get(file) === stamp) continue;
        try {
          await savePrivate(this.local(file), await bytes(box, file));
          previous.set(file, stamp);
        } catch {
          // One file disappearing mid-snapshot must not block other backups.
          incomplete = true;
        }
      }
      if (incomplete) throw new Error('Incomplete snapshot');
    });
  }
}
