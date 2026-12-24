import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { AutomationRecord, MemoryRecord } from '@manus-next/shared';
import { isMemoryCategory } from './memory.js';
import type { OrchestratorEngine } from './engine.js';
import { SessionNotFoundError, ValidationError } from './engine.js';
import { nowIso } from './util.js';

type AsyncRoute = (req: Request, res: Response, next: NextFunction) => Promise<void> | void;

function wrap(fn: AsyncRoute) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err: unknown) => {
        if (res.headersSent) {
          next(err);
          return;
        }
        if (err instanceof SessionNotFoundError) {
          res.status(404).json({ error: err.message });
          return;
        }
        if (err instanceof ValidationError) {
          res.status(400).json({ error: err.message });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const status = /not found/i.test(msg) ? 404 : 500;
        res.status(status).json({ error: msg });
      });
  };
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${field} must be a non-empty string`);
  return value;
}

function requireSession(engine: OrchestratorEngine, id: string): void {
  if (!engine.store.getSession(id)) throw new SessionNotFoundError(id);
}

function paramId(req: Request): string {
  const v = req.params.id;
  return Array.isArray(v) ? (v[0] ?? '') : String(v ?? '');
}

function optionalBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

/**
 * Mount all frozen REST + SSE endpoints owned by the orchestrator (`protocol.ts` & `contracts.ts`).
 * Returns 200 on success across endpoints to match the platform's uniform API convention.
 */
export function registerOrchestratorRoutes(app: Express, engine: OrchestratorEngine): void {
  // Body parser scoped safely: idempotent if server entry already parsed JSON; converts
  // malformed JSON / oversized body parser errors into clean JSON responses.
  app.use(express.json({ limit: '16mb' }));
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err) {
      const status = typeof (err as { status?: unknown }).status === 'number' ? ((err as { status: number }).status) : 400;
      res.status(status >= 400 && status < 600 ? status : 400).json({ error: 'Invalid request body' });
      return;
    }
    next();
  });

  // ------------------------------------------------------------- sessions
  app.get(
    '/api/sessions',
    wrap((_req, res) => {
      engine.store.ensureMainSession();
      res.json({ sessions: engine.store.listSessions() });
    })
  );

  app.post(
    '/api/sessions',
    wrap((req, res) => {
      const kind = req.body?.kind === 'main' ? 'main' : 'side';
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      const session = kind === 'main' ? engine.store.ensureMainSession() : engine.createSideSession(title);
      res.json({ session });
    })
  );

  app.get(
    '/api/sessions/:id',
    wrap((req, res) => {
      const id = paramId(req);
      const session = engine.store.getSession(id);
      if (!session) throw new SessionNotFoundError(id);
      const messages = engine.store.listMessages(id);
      const tasks = engine.store.listTaskRuns(id);
      const artifacts = engine.store.listArtifacts({ sessionId: id });
      res.json({ session, messages, tasks, artifacts });
    })
  );

  app.patch(
    '/api/sessions/:id',
    wrap((req, res) => {
      const title = requireNonEmptyString(req.body?.title, 'title');
      const session = engine.renameSession(paramId(req), title);
      res.json({ session });
    })
  );

  app.delete(
    '/api/sessions/:id',
    wrap((req, res) => {
      const id = paramId(req);
      const clearFlag = req.query.clear === '1' || req.query.clear === 'true';
      if (id === 'main') {
        if (!clearFlag) throw new ValidationError('Main session cannot be deleted; pass ?clear=1 to clear its history');
        engine.clearSession(id);
        res.json({ ok: true });
        return;
      }
      engine.deleteSession(id);
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/sessions/:id/clear',
    wrap((req, res) => {
      requireSession(engine, paramId(req));
      engine.clearSession(paramId(req));
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/sessions/:id/messages',
    wrap((req, res) => {
      const content = requireNonEmptyString(req.body?.content, 'content');
      if (content.length > 50_000) throw new ValidationError('content is too long (max 50,000 chars)');
      const proMode = Boolean(req.body?.proMode);
      const attachmentPaths = Array.isArray(req.body?.attachmentPaths)
        ? req.body.attachmentPaths.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0)
        : undefined;
      const result = engine.postUserMessage(paramId(req), { content, proMode, attachmentPaths });
      res.json(result);
    })
  );

  app.post(
    '/api/sessions/:id/stop',
    wrap((req, res) => {
      engine.stopSession(paramId(req));
      res.json({ ok: true });
    })
  );

  // ------------------------------------------------------------- realtime SSE
  const attachSse = (req: Request, res: Response, sessionId: string | null) => {
    engine.hub.attach(req, res, sessionId, {
      type: 'connected',
      timestamp: nowIso(),
      sandbox: engine.sandbox.getInfo()
    });
  };

  app.get('/api/events', (req, res) => attachSse(req, res, null));
  app.get(
    '/api/sessions/:id/events',
    wrap((req, res) => {
      requireSession(engine, paramId(req));
      attachSse(req, res, paramId(req));
    })
  );

  // ------------------------------------------------------------- memories
  app.get(
    '/api/memories',
    wrap((req, res) => {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const category = typeof req.query.category === 'string' ? req.query.category : '';
      let memories = q ? engine.store.searchMemories(q, 100) : engine.store.listMemories();
      if (isMemoryCategory(category)) memories = memories.filter((m) => m.category === category);
      res.json({ memories });
    })
  );

  app.post(
    '/api/memories',
    wrap((req, res) => {
      const content = requireNonEmptyString(req.body?.content, 'content');
      const rawCategory = req.body?.category ?? 'fact';
      if (!isMemoryCategory(rawCategory)) throw new ValidationError(`Invalid memory category: ${String(rawCategory)}`);
      const category: MemoryRecord['category'] = rawCategory;
      const { memory } = engine.saveMemory({
        category,
        content,
        pinned: Boolean(req.body?.pinned)
      });
      res.json({ memory });
    })
  );

  app.patch(
    '/api/memories/:id',
    wrap((req, res) => {
      const patch: Partial<Pick<MemoryRecord, 'content' | 'category' | 'pinned'>> = {};
      if (req.body?.content !== undefined) patch.content = requireNonEmptyString(req.body.content, 'content').trim();
      if (req.body?.category !== undefined) {
        if (!isMemoryCategory(req.body.category)) throw new ValidationError(`Invalid memory category: ${String(req.body.category)}`);
        patch.category = req.body.category;
      }
      const pinned = optionalBoolean(req.body?.pinned);
      if (pinned !== undefined) patch.pinned = pinned;
      const memory = engine.updateMemory(paramId(req), patch);
      if (!memory) throw new SessionNotFoundError(`Memory not found: ${paramId(req)}`);
      res.json({ memory });
    })
  );

  app.delete(
    '/api/memories/:id',
    wrap((req, res) => {
      engine.store.deleteMemory(paramId(req));
      res.json({ ok: true });
    })
  );

  // ------------------------------------------------------------- goals
  app.get(
    '/api/goals',
    wrap((_req, res) => {
      res.json({ goals: engine.store.listGoals() });
    })
  );

  app.post(
    '/api/goals',
    wrap((req, res) => {
      const title = requireNonEmptyString(req.body?.title, 'title');
      const description = typeof req.body?.description === 'string' ? req.body.description : undefined;
      const goal = engine.createGoal({ title, description });
      res.json({ goal });
    })
  );

  app.patch(
    '/api/goals/:id',
    wrap((req, res) => {
      const patch: Parameters<OrchestratorEngine['store']['updateGoal']>[1] = {};
      if (req.body?.title !== undefined) patch.title = requireNonEmptyString(req.body.title, 'title');
      if (req.body?.description !== undefined && typeof req.body.description === 'string') patch.description = req.body.description;
      if (req.body?.status !== undefined) {
        if (req.body.status !== 'active' && req.body.status !== 'completed') {
          throw new ValidationError("status must be 'active' or 'completed'");
        }
        patch.status = req.body.status;
      }
      if (req.body?.note !== undefined) patch.note = requireNonEmptyString(req.body.note, 'note');
      const goal = engine.store.updateGoal(paramId(req), patch);
      if (!goal) throw new SessionNotFoundError(`Goal not found: ${paramId(req)}`);
      res.json({ goal });
    })
  );

  app.delete(
    '/api/goals/:id',
    wrap((req, res) => {
      engine.store.deleteGoal(paramId(req));
      res.json({ ok: true });
    })
  );

  // ------------------------------------------------------------- automations
  app.get(
    '/api/automations',
    wrap((_req, res) => {
      res.json({ automations: engine.store.listAutomations() });
    })
  );

  app.post(
    '/api/automations',
    wrap((req, res) => {
      const name = requireNonEmptyString(req.body?.name, 'name');
      const cronExpression = requireNonEmptyString(req.body?.cronExpression, 'cronExpression');
      const prompt = requireNonEmptyString(req.body?.prompt, 'prompt');
      const targetSessionId =
        typeof req.body?.targetSessionId === 'string' && req.body.targetSessionId.trim()
          ? req.body.targetSessionId.trim()
          : undefined;
      const automation: AutomationRecord = engine.createAutomation({
        name,
        cronExpression,
        prompt,
        targetSessionId,
        enabled: optionalBoolean(req.body?.enabled)
      });
      res.json({ automation });
    })
  );

  app.patch(
    '/api/automations/:id',
    wrap((req, res) => {
      const patch: Parameters<OrchestratorEngine['updateAutomation']>[1] = {};
      const enabled = optionalBoolean(req.body?.enabled);
      if (enabled !== undefined) patch.enabled = enabled;
      if (req.body?.name !== undefined) patch.name = requireNonEmptyString(req.body.name, 'name');
      if (req.body?.cronExpression !== undefined) patch.cronExpression = requireNonEmptyString(req.body.cronExpression, 'cronExpression');
      if (req.body?.prompt !== undefined) patch.prompt = requireNonEmptyString(req.body.prompt, 'prompt');
      if (typeof req.body?.targetSessionId === 'string') patch.targetSessionId = req.body.targetSessionId;
      const automation = engine.updateAutomation(paramId(req), patch);
      if (!automation) throw new SessionNotFoundError(`Automation not found: ${paramId(req)}`);
      res.json({ automation });
    })
  );

  app.delete(
    '/api/automations/:id',
    wrap((req, res) => {
      engine.deleteAutomation(paramId(req));
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/automations/:id/run',
    wrap(async (req, res) => {
      const result = await engine.triggerAutomation(paramId(req));
      res.json(result);
    })
  );

  // ------------------------------------------------------------- skills & artifacts
  app.get(
    '/api/skills',
    wrap(async (_req, res) => {
      const skills = await engine.skills.list();
      res.json({ skills });
    })
  );

  app.get(
    '/api/artifacts',
    wrap((req, res) => {
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      res.json({ artifacts: engine.store.listArtifacts(sessionId ? { sessionId } : {}) });
    })
  );
}
