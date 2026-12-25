import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Express } from 'express';
import type {
  RealtimeEvent,
  SharedSandboxInfo,
  WorkspaceFileEntry
} from '@manus-next/shared';
import type { AppConfig } from './config.js';

export interface SandboxExecOptions {
  /** Read-only catalog scan. Never boot, reconnect, snapshot or extend the idle window. */
  passive?: boolean;
  cwd?: string;
  timeoutMs?: number;
  /** Cancelling this signal terminates the guest command's whole process group. */
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxBrowserActionInput {
  action: 'navigate' | 'click' | 'type' | 'scroll' | 'extract' | 'screenshot' | 'evaluate';
  url?: string;
  selector?: string;
  text?: string;
  pressEnter?: boolean;
  direction?: 'up' | 'down';
  amount?: number;
  script?: string;
}

export interface SandboxBrowserActionResult {
  ok: boolean;
  url?: string;
  title?: string;
  content?: string;
  screenshotUrl?: string | null;
  error?: string;
}

export interface SandboxDesktopActionInput {
  action: 'screenshot' | 'click' | 'double_click' | 'type' | 'key' | 'move';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
}

export interface SandboxDesktopActionResult {
  ok: boolean;
  screenshotUrl?: string | null;
  detail?: string;
  error?: string;
}

/**
 * Shared Persistent E2B Computer Service Contract (Owned by `src/sandbox/`).
 */
export interface SandboxService {
  getInfo(): SharedSandboxInfo;
  ensureReady(): Promise<SharedSandboxInfo>;
  restartServices(): Promise<SharedSandboxInfo>;
  execCommand(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>;
  readFile(sandboxPath: string): Promise<{ content: string; bytes: Buffer; sizeBytes: number; mimeType: string }>;
  writeFile(sandboxPath: string, content: string | Buffer): Promise<{ path: string; sizeBytes: number }>;
  listFiles(dirPath?: string): Promise<WorkspaceFileEntry[]>;
  browserAction(input: SandboxBrowserActionInput): Promise<SandboxBrowserActionResult>;
  desktopAction(input: SandboxDesktopActionInput): Promise<SandboxDesktopActionResult>;
  captureScreenshot(): Promise<{ screenshotUrl: string; capturedAt: string }>;
  onStatusChange(listener: (info: SharedSandboxInfo) => void): () => void;
  registerRoutes(app: Express): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  shutdown(): Promise<void>;
}

/**
 * Dual-Model Parent/Child Orchestrator & Personal Agent Store Contract (Owned by `src/orchestrator/`).
 */
export interface OrchestratorDeps {
  config: AppConfig;
  sandbox: SandboxService;
}

export interface OrchestratorService {
  registerRoutes(app: Express): void;
  broadcastEvent(event: RealtimeEvent): void;
  shutdown(): Promise<void>;
}
