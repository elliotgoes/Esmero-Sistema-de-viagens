import { getToken } from './state.js';

export interface RealtimeStreamEvent {
  type: 'message.created' | 'message.deleted' | 'conversation.read' | 'poll.updated' | 'notification.created';
  conversation_id?: number;
  payload: Record<string, unknown>;
  timestamp: string;
}

type StreamListener = (event: RealtimeStreamEvent) => void;

const listeners = new Set<StreamListener>();
let abortCtrl: AbortController | null = null;
let reconnectTimer: number | null = null;
let connectedToken: string | null = null;

export function subscribeRealtime(listener: StreamListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function dispatch(event: RealtimeStreamEvent): void {
  for (const fn of listeners) {
    try {
      fn(event);
    } catch {
      // Ignore isolated subscriber errors.
    }
  }
}

export function stopRealtimeStream(): void {
  connectedToken = null;
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (abortCtrl) {
    abortCtrl.abort();
    abortCtrl = null;
  }
}

export function startRealtimeStream(): void {
  const token = getToken();
  if (!token) {
    stopRealtimeStream();
    return;
  }
  if (connectedToken === token && abortCtrl && !abortCtrl.signal.aborted) {
    return;
  }
  stopRealtimeStream();
  connectedToken = token;
  void connectLoop(token, 1500);
}

async function connectLoop(token: string, retryDelayMs: number): Promise<void> {
  if (connectedToken !== token || getToken() !== token) return;
  const ctrl = new AbortController();
  abortCtrl = ctrl;

  try {
    const res = await fetch('/api/teamtalk/stream', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      if (res.status === 401 || res.status === 403) {
        stopRealtimeStream();
        return;
      }
      throw new Error(`SSE HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let nextRetry = 1500;

    while (!ctrl.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const lines = block.split('\n');
        let dataStr = '';
        for (const line of lines) {
          if (line.startsWith('data:')) {
            dataStr += line.slice(5).trim();
          }
        }
        if (!dataStr) continue;
        try {
          const parsed = JSON.parse(dataStr) as Partial<RealtimeStreamEvent>;
          if (parsed.type && parsed.payload) {
            dispatch(parsed as RealtimeStreamEvent);
          }
        } catch {
          // Ignore keepalive or malformed frame.
        }
      }
      nextRetry = 1500;
    }

    if (!ctrl.signal.aborted && connectedToken === token) {
      reconnectTimer = window.setTimeout(() => void connectLoop(token, nextRetry), nextRetry);
    }
  } catch {
    if (ctrl.signal.aborted || connectedToken !== token) return;
    const nextDelay = Math.min(15_000, Math.round(retryDelayMs * 1.6));
    reconnectTimer = window.setTimeout(() => void connectLoop(token, nextDelay), retryDelayMs);
  }
}
