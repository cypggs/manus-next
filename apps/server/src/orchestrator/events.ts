import type { Request, Response } from 'express';
import type { RealtimeEvent } from '@manus-next/shared';

interface SseClient {
  id: number;
  res: Response;
  sessionId: string | null;
}

/** Extract the session an event belongs to (null = global, delivered to everyone). */
export function eventSessionId(event: RealtimeEvent): string | null {
  switch (event.type) {
    case 'session.updated':
      return event.session.id;
    case 'message.created':
      return event.message.sessionId;
    case 'message.delta':
      return event.sessionId;
    case 'task.updated':
      return event.task.sessionId;
    case 'action.updated':
      return event.action.sessionId;
    case 'artifact.created':
      return event.artifact.sessionId;
    default:
      return null;
  }
}

/**
 * Server-Sent Events hub for `/api/events` (global) and `/api/sessions/:id/events` (filtered).
 * Sends a comment heartbeat periodically so proxies (Cloudflare/nginx) keep the stream open.
 */
export class EventHub {
  private clients = new Map<number, SseClient>();
  private nextId = 1;
  private heartbeat: NodeJS.Timeout;
  private listeners = new Set<(e: RealtimeEvent) => void>();

  constructor(heartbeatMs = 15_000) {
    this.heartbeat = setInterval(() => {
      for (const c of this.clients.values()) this.safeWrite(c, `: ping ${Date.now()}\n\n`);
    }, heartbeatMs);
    this.heartbeat.unref?.();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** In-process subscription (used by tests and automation bookkeeping). */
  subscribe(listener: (e: RealtimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  attach(req: Request, res: Response, sessionId: string | null, initial: RealtimeEvent): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    req.socket.setKeepAlive?.(true);
    req.socket.setNoDelay?.(true);
    req.socket.setTimeout?.(0);
    const client: SseClient = { id: this.nextId++, res, sessionId };
    this.clients.set(client.id, client);
    this.safeWrite(client, `retry: 3000\n\n`);
    this.safeWrite(client, `data: ${JSON.stringify(initial)}\n\n`);
    const cleanup = () => {
      this.clients.delete(client.id);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  broadcast(event: RealtimeEvent): void {
    const sid = eventSessionId(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const c of this.clients.values()) {
      if (c.sessionId && sid && c.sessionId !== sid) continue;
      this.safeWrite(c, payload);
    }
    for (const l of this.listeners) {
      try {
        // Listeners get a snapshot so later in-place mutations of live records are not observed.
        l(JSON.parse(payload.slice(6)) as RealtimeEvent);
      } catch {
        /* listener errors never break broadcasting */
      }
    }
  }

  private safeWrite(c: SseClient, chunk: string): void {
    try {
      if (!c.res.writableEnded) c.res.write(chunk);
    } catch {
      this.clients.delete(c.id);
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const c of this.clients.values()) {
      try {
        c.res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    this.listeners.clear();
  }
}
