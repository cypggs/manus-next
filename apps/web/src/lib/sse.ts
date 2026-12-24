import type { RealtimeEvent } from '@manus-next/shared';

export type SseConnectionState = 'connecting' | 'open' | 'reconnecting';

export interface SseClientOptions {
  url?: string;
  onEvent: (event: RealtimeEvent) => void;
  onStateChange?: (state: SseConnectionState) => void;
  onReconnected?: () => void;
}

export function createRealtimeStream(options: SseClientOptions): () => void {
  const url = options.url ?? '/api/events';
  let source: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let closed = false;
  let hasConnectedOnce = false;
  let attempt = 0;

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const connect = () => {
    if (closed) return;
    clearReconnect();
    options.onStateChange?.(hasConnectedOnce ? 'reconnecting' : 'connecting');

    const es = new EventSource(url);
    source = es;

    es.onopen = () => {
      const wasReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      attempt = 0;
      options.onStateChange?.('open');
      if (wasReconnect) {
        options.onReconnected?.();
      }
    };

    es.onmessage = (msg) => {
      if (!msg.data || msg.data === ':heartbeat') return;
      try {
        const parsed = JSON.parse(msg.data) as RealtimeEvent;
        if (parsed && typeof parsed.type === 'string') {
          options.onEvent(parsed);
        }
      } catch {
        // Ignore non-JSON keepalive comments or partial frames
      }
    };

    es.onerror = () => {
      es.close();
      if (source === es) {
        source = null;
      }
      if (closed) return;
      options.onStateChange?.('reconnecting');
      const delayMs = Math.min(1000 * Math.pow(1.6, attempt), 10000);
      attempt += 1;
      reconnectTimer = window.setTimeout(connect, delayMs);
    };
  };

  connect();

  return () => {
    closed = true;
    clearReconnect();
    if (source) {
      source.close();
      source = null;
    }
  };
}
