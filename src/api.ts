// Bridge client — HTTP for snapshots + POST, WS for live frames.
//
// The single public surface is `connect(store)`: it negotiates WS, falls back
// to polling, and pushes every update into the SessionStore. `sendMessage`
// is the inbound POST. Nothing else in the UI should fetch directly.

import type {
  Session, WsFrame, FullTask,
  SupervisorWorker, SupervisorAgent, SupervisorSkill, SupervisorMcpServer,
  SupervisorHouse,
} from "./types";
import type { SessionStore } from "./state";

const HTTP_BASE = "http://127.0.0.1:2469";
const WS_URL = "ws://127.0.0.1:2469/events";

const WS_BACKOFF_SCHEDULE_MS = [500, 1000, 2000, 4000, 8000, 16000];
const POLL_INTERVAL_MS = 5000;

export async function fetchAllSessions(): Promise<Session[]> {
  // The /transcripts index returns thin summaries; we follow up with one
  // GET per role to pull the full session.json. With retention=20 and a
  // handful of roles this is small enough that fan-out doesn't matter.
  const indexResp = await fetch(`${HTTP_BASE}/transcripts`);
  if (!indexResp.ok) throw new Error(`/transcripts → ${indexResp.status}`);
  const index = (await indexResp.json()) as { roles: { role: string }[] };
  const sessions = await Promise.all(
    index.roles.map(async (r) => {
      const resp = await fetch(`${HTTP_BASE}/transcripts/${encodeURIComponent(r.role)}`);
      if (!resp.ok) return null;
      return (await resp.json()) as Session;
    }),
  );
  return sessions.filter((s): s is Session => s !== null);
}

export async function fetchWorkers(): Promise<SupervisorWorker[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/workers`);
  if (!r.ok) throw new Error(`/supervisor/workers → ${r.status}`);
  const body = (await r.json()) as { workers: SupervisorWorker[] };
  return body.workers ?? [];
}

export async function fetchAgents(): Promise<SupervisorAgent[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/agents`);
  if (!r.ok) throw new Error(`/supervisor/agents → ${r.status}`);
  const body = (await r.json()) as { agents: SupervisorAgent[] };
  return body.agents ?? [];
}

export async function fetchSkills(): Promise<SupervisorSkill[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/skills`);
  if (!r.ok) throw new Error(`/supervisor/skills → ${r.status}`);
  const body = (await r.json()) as { skills: SupervisorSkill[] };
  return body.skills ?? [];
}

export async function fetchMcpServers(): Promise<SupervisorMcpServer[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/mcp`);
  if (!r.ok) throw new Error(`/supervisor/mcp → ${r.status}`);
  const body = (await r.json()) as { servers: SupervisorMcpServer[] };
  return body.servers ?? [];
}

export async function fetchHouses(): Promise<SupervisorHouse[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/houses`);
  if (!r.ok) throw new Error(`/supervisor/houses → ${r.status}`);
  const body = (await r.json()) as { houses: SupervisorHouse[] };
  return body.houses ?? [];
}

export async function fetchTask(role: string, taskId: string): Promise<FullTask | null> {
  const resp = await fetch(
    `${HTTP_BASE}/transcripts/${encodeURIComponent(role)}/${encodeURIComponent(taskId)}`,
  );
  if (!resp.ok) return null;
  return (await resp.json()) as FullTask;
}

export async function sendSupervisorCommand(
  command: string, sender = "user@monitor",
): Promise<string> {
  const resp = await fetch(`${HTTP_BASE}/supervisor/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, sender }),
  });
  if (!resp.ok) {
    let err = "command failed";
    try {
      const body = (await resp.json()) as { error?: string };
      if (body.error) err = body.error;
    } catch { /* ignore */ }
    throw new Error(err);
  }
  const body = (await resp.json()) as { task_id: string };
  return body.task_id;
}

export async function sendMessage(role: string, content: string, sender = "user@monitor"): Promise<string> {
  const resp = await fetch(`${HTTP_BASE}/messages/${encodeURIComponent(role)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, sender }),
  });
  if (!resp.ok) {
    let err = "send failed";
    try {
      const body = (await resp.json()) as { error?: string };
      if (body.error) err = body.error;
    } catch { /* ignore parse error */ }
    throw new Error(err);
  }
  const body = (await resp.json()) as { task_id: string };
  return body.task_id;
}

/**
 * Maintain a live link to the bridge.
 *
 * Strategy:
 *  1. Open WebSocket. If it succeeds, snapshot + frames flow through it.
 *  2. On WS close/error, schedule a reconnect with exponential backoff
 *     (capped) AND start an HTTP poll loop so the UI keeps moving in the
 *     interim.
 *  3. Each successful WS open cancels any in-flight poll loop.
 *  4. The store tags itself with the current connection mode ("ws" |
 *     "poll" | "error") so the panel can render a status dot.
 */
export function connect(store: SessionStore): { close: () => void } {
  let closed = false;
  let ws: WebSocket | null = null;
  let wsBackoffIdx = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const pollOnce = async () => {
    try {
      const sessions = await fetchAllSessions();
      store.replaceAll(sessions);
      store.setConnState("poll");
    } catch {
      store.setConnState("error");
    }
  };

  const schedulePoll = () => {
    stopPolling();
    void pollOnce();
    const tick = async () => {
      if (closed) return;
      await pollOnce();
      pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
    };
    pollTimer = setTimeout(tick, POLL_INTERVAL_MS);
  };

  const openWs = () => {
    if (closed) return;
    try {
      ws = new WebSocket(WS_URL);
    } catch {
      scheduleReconnect();
      schedulePoll();
      return;
    }
    ws.onopen = () => {
      wsBackoffIdx = 0;
      store.setConnState("ws");
      stopPolling();
    };
    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(ev.data as string) as WsFrame;
        applyFrame(store, frame);
      } catch {
        /* ignore malformed frames */
      }
    };
    const onDown = () => {
      if (closed) return;
      ws = null;
      scheduleReconnect();
      // Fall back to polling immediately so the UI stays current.
      if (pollTimer === null) schedulePoll();
    };
    ws.onclose = onDown;
    ws.onerror = onDown;
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null) return;
    const delay = WS_BACKOFF_SCHEDULE_MS[
      Math.min(wsBackoffIdx, WS_BACKOFF_SCHEDULE_MS.length - 1)
    ];
    wsBackoffIdx += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openWs();
    }, delay);
  };

  // Kick off with a single HTTP snapshot so the UI shows *something*
  // before the WS open completes (or fails). The snapshot the WS sends
  // on open will replace it.
  void pollOnce();
  openWs();

  return {
    close: () => {
      closed = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      stopPolling();
      ws?.close();
    },
  };
}

function applyFrame(store: SessionStore, frame: WsFrame): void {
  switch (frame.type) {
    case "snapshot":
      store.replaceAll(frame.roles);
      return;
    case "task_pending":
      store.addPendingTask(frame.role, frame.task);
      return;
    case "task_claimed":
      store.upsertTask(frame.role, frame.task, frame.task.task_id);
      return;
    case "task_done":
      store.upsertTask(frame.role, frame.task, null);
      return;
    case "task_notify":
      store.bumpNotifyCount(frame.role, frame.task_id, frame.notify_count);
      return;
    case "task_abandoned":
      store.abandonTask(frame.role, frame.task_id, frame.ended_at);
      return;
  }
}
