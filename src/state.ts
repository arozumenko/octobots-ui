// Single source of truth shared by the Phaser scene and the side panel.
//
// `replaceAll` is the snapshot path; the other mutators apply per-frame
// deltas from the WS. Every mutation fires `onChange` listeners — both
// consumers subscribe and reconcile their own view.

import type {
  BuildingAction, BuildingKind, ConnState, Session, SessionTask,
} from "./types";

type ChangeListener = (snapshot: Session[]) => void;
type StateListener = (state: ConnState) => void;
type SelectListener = (role: string | null) => void;
type BuildingListener = (kind: BuildingKind | null) => void;
type ActionListener = (action: BuildingAction | null) => void;

export class SessionStore {
  private sessions: Map<string, Session> = new Map();
  private connState: ConnState = "init";
  private selectedRole: string | null = null;
  private selectedBuilding: BuildingKind | null = null;
  private selectedAction: BuildingAction | null = null;
  private changeListeners = new Set<ChangeListener>();
  private stateListeners = new Set<StateListener>();
  private selectListeners = new Set<SelectListener>();
  private buildingListeners = new Set<BuildingListener>();
  private actionListeners = new Set<ActionListener>();

  // ----- subscriptions -----

  onChange(cb: ChangeListener): () => void {
    this.changeListeners.add(cb);
    cb(this.snapshot());
    return () => this.changeListeners.delete(cb);
  }
  onConnState(cb: StateListener): () => void {
    this.stateListeners.add(cb);
    cb(this.connState);
    return () => this.stateListeners.delete(cb);
  }
  onSelect(cb: SelectListener): () => void {
    this.selectListeners.add(cb);
    cb(this.selectedRole);
    return () => this.selectListeners.delete(cb);
  }
  onSelectBuilding(cb: BuildingListener): () => void {
    this.buildingListeners.add(cb);
    cb(this.selectedBuilding);
    return () => this.buildingListeners.delete(cb);
  }
  onSelectAction(cb: ActionListener): () => void {
    this.actionListeners.add(cb);
    cb(this.selectedAction);
    return () => this.actionListeners.delete(cb);
  }

  // ----- reads -----

  snapshot(): Session[] {
    return [...this.sessions.values()].sort((a, b) => a.role.localeCompare(b.role));
  }
  get(role: string): Session | undefined {
    return this.sessions.get(role);
  }
  getSelected(): Session | undefined {
    return this.selectedRole ? this.sessions.get(this.selectedRole) : undefined;
  }

  // ----- mutations -----

  replaceAll(sessions: Session[]): void {
    this.sessions.clear();
    for (const s of sessions) this.sessions.set(s.role, s);
    this.fireChange();
  }

  upsertTask(role: string, task: SessionTask, currentTaskId: string | null): void {
    let sess = this.sessions.get(role);
    if (!sess) {
      // First time we hear about this role (bridge restarted, role spawned
      // mid-session, etc.). Build a stub; the next snapshot/poll will
      // backfill missing fields like started_at + session_id.
      sess = {
        session_id: "unknown",
        role,
        started_at: task.started_at,
        current_task_id: currentTaskId,
        tasks: [],
      };
      this.sessions.set(role, sess);
    }
    // Dedup by task_id, then prepend so newest stays first.
    sess.tasks = [task, ...sess.tasks.filter((t) => t.task_id !== task.task_id)];
    sess.current_task_id = currentTaskId;
    this.fireChange();
  }

  addPendingTask(role: string, task: SessionTask): void {
    // Like upsertTask but leaves current_task_id alone — a pending task
    // is queued, not in flight. The next task_claimed for this same
    // task_id will flip it to processing and set current_task_id.
    let sess = this.sessions.get(role);
    if (!sess) {
      sess = {
        session_id: "unknown",
        role,
        started_at: task.started_at,
        current_task_id: null,
        tasks: [],
      };
      this.sessions.set(role, sess);
    }
    if (sess.tasks.some((t) => t.task_id === task.task_id)) {
      // Already known — claim/done may have arrived first; don't downgrade.
      return;
    }
    sess.tasks = [task, ...sess.tasks];
    this.fireChange();
  }

  bumpNotifyCount(role: string, taskId: string, count: number): void {
    const sess = this.sessions.get(role);
    if (!sess) return;
    const entry = sess.tasks.find((t) => t.task_id === taskId);
    if (!entry) return;
    entry.notify_count = count;
    this.fireChange();
  }

  abandonTask(role: string, taskId: string, endedAt: number): void {
    const sess = this.sessions.get(role);
    if (!sess) return;
    const entry = sess.tasks.find((t) => t.task_id === taskId);
    if (entry) {
      entry.status = "abandoned";
      entry.ended_at = endedAt;
    }
    if (sess.current_task_id === taskId) sess.current_task_id = null;
    this.fireChange();
  }

  // ----- connection state -----

  setConnState(state: ConnState): void {
    if (this.connState === state) return;
    this.connState = state;
    for (const cb of this.stateListeners) cb(state);
  }

  // ----- selection -----

  select(role: string | null): void {
    if (this.selectedRole === role) return;
    this.selectedRole = role;
    for (const cb of this.selectListeners) cb(role);
  }

  selectBuilding(kind: BuildingKind | null): void {
    if (this.selectedBuilding === kind) return;
    this.selectedBuilding = kind;
    for (const cb of this.buildingListeners) cb(kind);
  }

  getSelectedBuilding(): BuildingKind | null {
    return this.selectedBuilding;
  }

  selectAction(action: BuildingAction | null): void {
    // Idempotent on identical action (compare by building+action ids).
    const eq = (a: BuildingAction | null, b: BuildingAction | null) =>
      a === b || (!!a && !!b && a.building === b.building && a.action === b.action);
    if (eq(this.selectedAction, action)) return;
    this.selectedAction = action;
    for (const cb of this.actionListeners) cb(action);
  }

  getSelectedAction(): BuildingAction | null {
    return this.selectedAction;
  }

  // ----- internals -----

  private fireChange(): void {
    const snap = this.snapshot();
    for (const cb of this.changeListeners) cb(snap);
  }
}
