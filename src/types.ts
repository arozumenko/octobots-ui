// Types mirror the JSON the bridge serves at http://127.0.0.1:2469.
// See supervisor/docs/bridge.md ("HTTP + WS endpoint") for the
// authoritative shape. Anything optional reflects what the server may or
// may not emit in a given version.

export interface SessionTask {
  task_id: string;
  sender: string;
  status: "pending" | "processing" | "done" | "abandoned";
  started_at: number;
  ended_at: number | null;
  prompt_preview: string;
  response_preview: string;
  notify_count: number;
}

export interface Session {
  session_id: string;
  role: string;
  started_at: number;
  current_task_id: string | null;
  tasks: SessionTask[];
}

export interface RolesIndexEntry {
  role: string;
  session_id: string;
  started_at: number;
  current_task_id: string | null;
  task_count: number;
}

export interface RolesIndex {
  roles: RolesIndexEntry[];
}

export interface ActivityEntry {
  ts: number;
  kind: string;
  channel?: string;
  preview?: string;
}

export interface FullTask {
  task_id: string;
  role: string;
  sender: string;
  prompt: string;
  started_at: number;
  ended_at: number | null;
  status: "pending" | "processing" | "done" | "abandoned";
  response: string | null;
  activity: ActivityEntry[];
}

// WebSocket frames the bridge sends on /events.
export type WsFrame =
  | { type: "snapshot"; roles: Session[] }
  | { type: "task_pending"; role: string; task: SessionTask }
  | { type: "task_claimed"; role: string; task: SessionTask }
  | { type: "task_done"; role: string; task: SessionTask }
  | { type: "task_notify"; role: string; task_id: string; notify_count: number; activity: ActivityEntry }
  | { type: "task_abandoned"; role: string; task_id: string; ended_at: number };

export type ConnState = "init" | "ws" | "poll" | "error";

// Building kinds on the island. Click → radial menu of actions; click an
// action → modal with that action's data.
export type BuildingKind =
  | "castle" | "tower" | "barracks" | "monastery" | "archery";

// An action selected from a building's radial menu. Drives which view
// renders in the DOM modal.
export interface BuildingAction {
  building: BuildingKind;
  action: string;          // e.g. "status", "board", "tasks", "inspect"
}

// Supervisor read-only views fetched from /supervisor/* endpoints.
export interface SupervisorWorker { role: string; pane: string; }
export interface SupervisorAgent  { name: string; skills?: string[]; }
export interface SupervisorSkill  { name: string; }
export interface SupervisorHouse  { name: string; }
export interface SupervisorMcpServer { name: string; command?: string; url?: string; }
