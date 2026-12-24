import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import type { ErrorRequestHandler, Express, Request, Response } from 'express';
import multer from 'multer';
import type { SandboxService } from '../contracts.js';
import { MAX_FILE, PublicError, ROOT, publicError } from './common.js';
import { mime, stream, workspacePath } from './files.js';
import type { Computer } from './lifecycle.js';

const upload = multer({
  storage: multer.memoryStorage(), preservePath: true,
  limits: { fileSize: MAX_FILE, files: 1, fields: 1, fieldSize: 4096, parts: 3 }
}).single('file');

function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    void handler(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      const safe = publicError(error);
      res.status(safe.status).json({ error: safe.message });
    });
  };
}

export function registerApi(app: Express, service: SandboxService, computer: Computer, dataDir: string) {
  app.use('/api/sandbox', (_req, res, next) => {
    res.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.get('/api/sandbox/status', (_req, res) => res.json({ sandbox: service.getInfo() }));
  app.post('/api/sandbox/ensure', route(async (_req, res) => {
    res.json({ sandbox: await service.ensureReady() });
  }));
  app.post('/api/sandbox/restart-services', route(async (_req, res) => {
    res.json({ sandbox: await service.restartServices() });
  }));
  app.get('/api/sandbox/screenshot', route(async (_req, res) => {
    res.json(await service.captureScreenshot());
  }));
  app.get('/api/sandbox/screenshots/:name', route(async (req, res) => {
    const name = String(req.params.name);
    const missing = new PublicError(404, 'Screenshot not found');
    if (!/^[a-f0-9-]{36}\.png$/.test(name)) throw missing;
    const data = await readFile(path.join(dataDir, 'screenshots', name)).catch(() => { throw missing; });
    res.type('png').end(data);
  }));
  app.get('/api/sandbox/files', route(async (req, res) => {
    const directory = workspacePath(req.query.path ?? ROOT, true);
    res.json({ path: directory, entries: await service.listFiles(directory) });
  }));
  app.get('/api/sandbox/files/content', route(async (req, res) => {
    const file = workspacePath(req.query.path);
    if (req.query.raw === '1' || req.query.download === '1') {
      await computer.use(box => stream(box, file, async source => {
        if (req.query.download === '1') res.attachment(path.posix.basename(file));
        // Untrusted HTML/SVG previews must not inherit the workbench origin.
        res.set('Content-Security-Policy', "sandbox allow-scripts; base-uri 'none'; form-action 'none'");
        res.type(mime(file));
        await pipeline(source, res);
      }));
      return;
    }
    const { content, mimeType } = await service.readFile(file);
    res.json({ content, mimeType });
  }));
  app.post('/api/sandbox/files/content', route(async (req, res) => {
    const file = workspacePath(req.body?.path);
    if (typeof req.body.content !== 'string') throw new PublicError(400, 'Text content required');
    await service.writeFile(file, req.body.content);
    res.json({ ok: true });
  }));
  app.post('/api/sandbox/files/upload', upload, route(async (req, res) => {
    if (!req.file) throw new PublicError(400, 'File required');
    const dir = workspacePath(req.body.dir ?? ROOT, true);
    // Busboy decodes unlabelled filename parameters as Latin-1.
    const raw = req.file.originalname;
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    const name = /[^\x00-\xff]/.test(raw) || decoded.includes('\ufffd') ? raw : decoded;
    if (!name || name === '.' || /[\\/]/.test(name)) throw new PublicError(400, 'Invalid filename');
    const file = workspacePath(dir + '/' + name);
    const { sizeBytes } = await service.writeFile(file, req.file.buffer);
    res.json({ path: file, entry: { path: file, name, sizeBytes, isDirectory: false } });
  }));

  // Also cover errors raised by the application's JSON parser before our routes.
  const invalid: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const large = error?.code === 'LIMIT_FILE_SIZE' || error?.status === 413;
    res.status(large ? 413 : 400).json({ error: large ? 'File too large' : 'Invalid request' });
  };
  app.use(['/api/sandbox', '/api/computer'], invalid);
}
