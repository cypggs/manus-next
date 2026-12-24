import type { Express } from 'express';
import type { OrchestratorDeps, OrchestratorService } from '../contracts.js';
import { OrchestratorEngine, type OrchestratorOptions } from './engine.js';
import { registerOrchestratorRoutes } from './routes.js';

export interface OrchestratorServiceHandle extends OrchestratorService {
  readonly engine: OrchestratorEngine;
}

/**
 * Factory entry point used by `apps/server/src/index.ts` (frozen `OrchestratorService` contract).
 * Instantiates the SQLite store (WAL + FTS5, pinned `main` session auto-initialised), restores
 * interrupted tasks to a consistent state, syncs cron automations, and serves REST + SSE routes.
 */
export function createOrchestratorService(
  deps: OrchestratorDeps,
  options: OrchestratorOptions = {}
): OrchestratorServiceHandle {
  const engine = new OrchestratorEngine(deps, options);
  return {
    engine,
    registerRoutes(app: Express) {
      registerOrchestratorRoutes(app, engine);
    },
    broadcastEvent(event) {
      engine.broadcast(event);
    },
    async shutdown() {
      await engine.shutdown();
    }
  };
}

export { OrchestratorEngine, SessionNotFoundError, ValidationError } from './engine.js';
export type { OrchestratorOptions, PostMessageInput, ChildTaskSpec, ActiveRun } from './engine.js';
export { registerOrchestratorRoutes } from './routes.js';
export { OrchestratorStore, MAIN_SESSION_TITLE, buildMemoryQuery } from './store.js';
export { ChildExecutor, TaskAbortError } from './child.js';
export type { ChildExecutorDeps, ChildOutcome, ChildRunHandle } from './child.js';
export { DeepSeekClient, StreamAccumulator, toWireMessages, buildRequestBody } from './llm.js';
export type { LlmClient, LlmMessage, LlmRequest, LlmResult, LlmToolCall, LlmToolSpec, DeepSeekClientOptions } from './llm.js';
export { extractMemories, parseMemoryExtractionJson, areMemoriesDuplicate, isMemoryCategory } from './memory.js';
export { runParentTurn } from './parent.js';
export { AutomationScheduler, isValidCron } from './automations.js';
export { EventHub } from './events.js';
export { SkillsRegistry, parseSkillScan } from './skills.js';
