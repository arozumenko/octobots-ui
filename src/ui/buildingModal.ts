// DOM modal for action selection. Listens to `selectedAction` and renders
// the appropriate view per (building, action). Read-only foundation.
// Write actions (Schedule/Loop, role add/remove) need the command channel
// — for now they render a "next iteration" stub.

import {
  fetchAgents, fetchMcpServers, fetchSkills, fetchWorkers,
  sendSupervisorCommand,
} from "../api";
import { avatarForRole } from "../heroAvatar";
import type { SessionStore } from "../state";
import type { BuildingAction, BuildingKind, Session } from "../types";

const HTTP_BASE = "http://127.0.0.1:2469";

const TITLES: Record<string, string> = {
  "castle:status":    "Town Hall · Status",
  "castle:board":     "Town Hall · Board",
  "castle:tasks":     "Town Hall · Tasks",
  "castle:health":    "Town Hall · Health",
  "tower:jobs":       "Tower · Scheduled Jobs",
  "tower:schedule":   "Tower · Schedule a Job",
  "tower:loop":       "Tower · Set a Loop",
  "barracks:list":    "Barracks · Workers",
  "barracks:add":     "Barracks · Add Role",
  "barracks:remove":  "Barracks · Remove Role",
  "barracks:clone":   "Barracks · Clone Role",
  "barracks:restart": "Barracks · Restart Role",
  "monastery:install":"Monastery · Install Skill",
  "monastery:attach": "Monastery · Attach Skill",
  "archery:inspect":  "Archery · MCP Servers",
};

function titleFor(a: BuildingAction): string {
  return TITLES[`${a.building}:${a.action}`] ?? `${a.building} · ${a.action}`;
}

// Build the wood frame per the user's spec.
//
// Per row composition (X dimension), N columns total:
//   X=0       : source col 0    (outer left cap)
//   X=1       : source col 1    (inner left transition)
//   X=2..N-3  : source col 3    (centre, repeats)
//   X=N-2     : source col 5    (inner right transition)
//   X=N-1     : source col 6    (outer right cap)
//
// Per column composition (Y dimension), M rows total:
//   Y=0       : source row 0    (outer top cap)
//   Y=1       : source row 1    (inner top accent)
//   Y=2..M-3  : source row 3    (expansion row, repeats — content height)
//   Y=M-2     : source row 5    (inner bottom accent)
//   Y=M-1     : source row 6    (outer bottom cap)
//
// → cell (x, y) shows source tile at (srcCol(x), srcRow(y)) of the 7×7
// wood-table.png sheet. No cropping; the sheet is rendered as-is via
// background-position offsets on each 64×64 cell.

function srcCol(x: number, cols: number): number {
  if (x === 0) return 0;
  if (x === 1) return 1;
  if (x === cols - 2) return 5;
  if (x === cols - 1) return 6;
  return 3;
}

function srcRow(y: number, rows: number): number {
  if (y === 0) return 0;
  if (y === 1) return 1;
  if (y === rows - 2) return 5;
  if (y === rows - 1) return 6;
  return 3;
}

function buildWoodFrame(card: HTMLElement, cols = 10, rows = 8): void {
  // Minimum is 5×5 (so all 5 column types and all 5 row types appear).
  if (cols < 5 || rows < 5) return;
  card.querySelectorAll<HTMLElement>(".frame-tile").forEach((el) => el.remove());
  card.style.setProperty("--frame-cols", String(cols));
  card.style.setProperty("--frame-rows", String(rows));
  const inner = card.querySelector(".building-modal-inner");

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const sx = srcCol(x, cols);
      const sy = srcRow(y, rows);
      const div = document.createElement("div");
      div.className = "frame-tile";
      div.style.gridRow = String(y + 1);
      div.style.gridColumn = String(x + 1);
      div.style.backgroundPosition = `${-sx * 64}px ${-sy * 64}px`;
      if (inner) card.insertBefore(div, inner);
      else card.appendChild(div);
    }
  }
}

// Auto-size the wood frame so it hugs the rendered content height.
//
//   inner CSS: grid-row: 2 / -2 → inner spans rows 2..M-1 (1-indexed) =
//   (rows − 2) cells × 64 px each. So the smallest M that fits the actual
//   content is:    rows = 2 + ceil(content_height / 64).
//
// Subtle bug to avoid: measuring inner.scrollHeight is wrong because inner
// has `overflow: hidden`, so its scrollHeight clamps DOWN to its own
// clientHeight when content is shorter and clamps UP only when content
// overflows. After the first build leaves inner taller than necessary,
// re-measuring inner.scrollHeight always returns the *current* inner
// height — so the frame never shrinks. Measure body.scrollHeight + header
// instead; those reflect the natural content size regardless of inner's
// current dimensions.
// Frame growth policy: 4 fixed frame rows (top cap+accent, bottom accent+cap)
// plus up to MAX_FILL_ROWS=7 fill rows. If the content would still overflow,
// body's own `overflow-y: auto` takes over and the modal scrolls.
const MAX_FILL_ROWS = 7;
const MIN_FILL_ROWS = 1;

function autoSizeFrame(card: HTMLElement, cols: number): void {
  const inner = card.querySelector<HTMLElement>(".building-modal-inner");
  const body = card.querySelector<HTMLElement>(".building-modal-body");
  const header = card.querySelector<HTMLElement>(".building-modal-header");
  if (!inner || !body || !header) return;
  // body.scrollHeight reflects the full natural content size regardless of
  // any clip caused by the current grid cell — that's what we want.
  // inner adds 8 top + 12 bottom padding; the header has a 12px margin below.
  const INNER_PADDING_VERTICAL = 8 + 12;
  const HEADER_MARGIN_BELOW = 12;
  const contentHeight =
    header.offsetHeight + HEADER_MARGIN_BELOW + body.scrollHeight + INNER_PADDING_VERTICAL;
  // Inner overlays rows 2..M-1 → (rows − 2) × 64 px usable. So:
  //   fillRows = ceil(contentHeight / 64),  total rows = fillRows + 4.
  // (The +4 = top cap row + top accent row + bottom accent row + bottom cap.)
  const fillRows = Math.min(
    MAX_FILL_ROWS,
    Math.max(MIN_FILL_ROWS, Math.ceil(contentHeight / 64) - 2),
  );
  buildWoodFrame(card, cols, fillRows + 4);
}

export function mountBuildingModal(store: SessionStore): void {
  const modal = byId<HTMLDivElement>("building-modal");
  const title = byId<HTMLHeadingElement>("building-modal-title");
  const body = byId<HTMLDivElement>("building-modal-body");
  const closeBtn = byId<HTMLButtonElement>("building-modal-close");
  const card = byId<HTMLDivElement>("building-modal-card");

  const FRAME_COLS = 12;
  // Initial placeholder frame — autoSizeFrame() replaces it immediately
  // after the first render with the right size.
  buildWoodFrame(card, FRAME_COLS, 5);

  closeBtn.addEventListener("click", () => store.selectAction(null));
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && store.getSelectedAction()) {
      store.selectAction(null);
    }
  });

  // Re-fit the frame whenever body content changes size for any reason —
  // async fetch landing, Cinzel font finishing to load, etc. The observer
  // measures body.scrollHeight (natural content size) so it's stable even
  // when the grid clips the visible area.
  let rafPending = 0;
  const refit = () => {
    if (rafPending) return;
    rafPending = requestAnimationFrame(() => {
      rafPending = 0;
      autoSizeFrame(card, FRAME_COLS);
    });
  };
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(refit).observe(body);
  }

  // Some action views (Tasks) subscribe to the live store so they
  // stay in sync with WS events. Track the active cleanup so we can
  // tear it down before mounting the next view (or on close).
  let activeCleanup: (() => void) | null = null;

  store.onSelectAction(async (action) => {
    if (activeCleanup) { activeCleanup(); activeCleanup = null; }
    if (action === null) {
      modal.hidden = true;
      return;
    }
    modal.hidden = false;
    title.textContent = titleFor(action);
    body.innerHTML = `<p class="loading">loading…</p>`;
    try {
      const cleanup = await renderAction(action, body, store, refit);
      if (typeof cleanup === "function") activeCleanup = cleanup;
    } catch (err) {
      body.innerHTML = `<p class="error">${escapeHtml(String(err))}</p>`;
    }
    // Wait for Cinzel to load so the first measurement uses correct metrics
    // (otherwise the fallback serif gives a different scrollHeight and the
    // frame jumps after fonts arrive).
    await (document.fonts?.ready ?? Promise.resolve());
    refit();
  });
}

type Cleanup = () => void;

async function renderAction(
  a: BuildingAction,
  body: HTMLElement,
  store: SessionStore,
  refit: () => void,
): Promise<Cleanup | void> {
  const key = `${a.building}:${a.action}` as const;
  switch (key) {
    // ── Castle ──────────────────────────────────────────────────────────
    case "castle:status":   return renderStatus(body);
    case "castle:board":    return renderBoard(body);
    case "castle:tasks":    return renderTasks(body, store, refit);
    case "castle:health":   return renderHealth(body);

    // ── Tower ───────────────────────────────────────────────────────────
    case "tower:jobs":      return renderJobs(body);
    case "tower:schedule":  body.innerHTML = renderStub("Schedule a Job",
      "Add cron-style scheduled jobs (interval / at / cron). Needs the supervisor command channel — coming next iteration.");
      return;
    case "tower:loop":      body.innerHTML = renderStub("Set a Loop",
      "Recurring loop trigger for an agent. Needs the supervisor command channel — coming next iteration.");
      return;

    // ── Barracks ────────────────────────────────────────────────────────
    case "barracks:list":    return renderRoleList(body);
    case "barracks:add":     return renderRoleAdd(body);
    case "barracks:remove":  return renderRoleRemove(body);
    case "barracks:clone":   return renderRoleClone(body);
    case "barracks:restart": return renderRoleRestart(body);

    // ── Monastery ───────────────────────────────────────────────────────
    case "monastery:install": return renderSkillInstall(body);
    case "monastery:attach":  return renderSkillAttach(body);

    // ── Other buildings ─────────────────────────────────────────────────
    case "archery:inspect":   return renderMcp(body);
    default:
      body.innerHTML = `<p class="empty">No view for ${escapeHtml(key)}</p>`;
  }
}

// ── Castle views ──────────────────────────────────────────────────────────

async function renderStatus(body: HTMLElement): Promise<void> {
  const [workers, tasks] = await Promise.all([
    fetchWorkers(),
    fetchPending(),
  ]);
  const pending = tasks.filter((t) => t.status === "pending").length;
  const processing = tasks.filter((t) => t.status === "processing").length;
  body.innerHTML = `
    <p class="hint"><strong>${workers.length}</strong> worker(s) managed by the supervisor.</p>
    <p class="hint"><strong>${pending}</strong> pending, <strong>${processing}</strong> in flight.</p>
    <ul class="worker-list">
      ${workers.map((w) => `
        <li>
          <img class="worker-avatar" src="${avatarForRole(w.role)}" alt="" />
          <strong>${escapeHtml(w.role)}</strong>
          <span>${escapeHtml(w.pane)}</span>
        </li>
      `).join("")}
    </ul>
  `;
}

async function renderBoard(body: HTMLElement): Promise<void> {
  const r = await fetch(`${HTTP_BASE}/supervisor/board`);
  if (!r.ok) throw new Error(`/supervisor/board → ${r.status}`);
  const data = (await r.json()) as { text: string; exists: boolean };
  if (!data.exists) {
    body.innerHTML = `<p class="empty">No <code>.octobots/board.md</code> yet.</p>`;
    return;
  }
  body.innerHTML = `<pre class="board-pre">${escapeHtml(data.text)}</pre>`;
}

// Reactive Tasks panel — derives rows from live sessions (same store the
// side panel uses), so when a dev's task flips to processing or fires a
// notify, the modal updates immediately rather than showing the stale
// snapshot we'd get from a one-shot DB fetch.
function renderTasks(
  body: HTMLElement, store: SessionStore, refit: () => void,
): Cleanup {
  const render = (sessions: Session[]) => {
    type Row = {
      role: string; sender: string; taskId: string;
      status: "pending" | "processing"; preview: string; notifyCount: number;
    };
    const rows: Row[] = [];
    for (const s of sessions) {
      for (const t of s.tasks) {
        if (t.status !== "pending" && t.status !== "processing") continue;
        rows.push({
          role: s.role, sender: t.sender, taskId: t.task_id, status: t.status,
          preview: t.prompt_preview, notifyCount: t.notify_count,
        });
      }
    }
    // In-flight first, newest within each group.
    rows.sort((a, b) => {
      if (a.status !== b.status) return a.status === "processing" ? -1 : 1;
      return 0;
    });

    if (rows.length === 0) {
      body.innerHTML = `<p class="empty">Taskbox is empty.</p>`;
      refit();
      return;
    }
    const pending = rows.filter((r) => r.status === "pending").length;
    const processing = rows.length - pending;
    body.innerHTML = `
      <p class="hint">
        <strong>${rows.length}</strong> task(s) — <strong>${pending}</strong> pending,
        <strong>${processing}</strong> in flight.
      </p>
      <ul class="task-list">${rows.map((r) => `
        <li class="task-row task-row-${escapeHtml(r.status)}">
          <span class="task-from">
            <img class="worker-avatar" src="${avatarForRole(r.sender)}" alt="" />
            <em>${escapeHtml(r.sender)}</em>
          </span>
          <span class="task-arrow">→</span>
          <span class="task-to">
            <img class="worker-avatar" src="${avatarForRole(r.role)}" alt="" />
            <strong>${escapeHtml(r.role)}</strong>
          </span>
          <span class="task-preview">${escapeHtml(r.preview)}</span>
          <span class="task-status task-status-${escapeHtml(r.status)}">
            ${escapeHtml(r.status)}${r.notifyCount > 0
              ? ` <em class="task-notify">·${r.notifyCount}</em>` : ""}
          </span>
        </li>
      `).join("")}</ul>
    `;
    refit();
  };
  return store.onChange(render);
}

async function renderHealth(body: HTMLElement): Promise<void> {
  // Synthesised — combine workers, agents, mcp, board presence.
  const [workersR, agentsR, mcpR, boardR] = await Promise.all([
    fetch(`${HTTP_BASE}/supervisor/workers`),
    fetch(`${HTTP_BASE}/supervisor/agents`),
    fetch(`${HTTP_BASE}/supervisor/mcp`),
    fetch(`${HTTP_BASE}/supervisor/board`),
  ]);
  const workers = (await workersR.json() as { workers: unknown[] }).workers;
  const agents  = (await agentsR.json()  as { agents:  unknown[] }).agents;
  const mcp     = (await mcpR.json()     as { servers: unknown[] }).servers;
  const board   = (await boardR.json()   as { exists: boolean }).exists;
  const ICON = "/assets/tinyswords/ui/icons";
  body.innerHTML = `
    <p class="hint">Supervisor health snapshot.</p>
    <ul class="health-list">
      <li>
        <img class="health-icon" src="${ICON}/icon-01.png" alt="" />
        <strong>Workers</strong><span>${workers.length} active</span>
      </li>
      <li>
        <img class="health-icon" src="${ICON}/icon-05.png" alt="" />
        <strong>Agents installed</strong><span>${agents.length}</span>
      </li>
      <li>
        <img class="health-icon" src="${ICON}/icon-06.png" alt="" />
        <strong>MCP servers</strong><span>${mcp.length}</span>
      </li>
      <li>
        <img class="health-icon" src="${ICON}/icon-02.png" alt="" />
        <strong>board.md</strong><span>${board ? "present" : "missing"}</span>
      </li>
    </ul>
  `;
}

async function renderJobs(body: HTMLElement): Promise<void> {
  const r = await fetch(`${HTTP_BASE}/supervisor/jobs`);
  if (!r.ok) throw new Error(`/supervisor/jobs → ${r.status}`);
  const data = (await r.json()) as { jobs: unknown[]; exists?: boolean };
  if (!data.exists || data.jobs.length === 0) {
    body.innerHTML = `<p class="empty">No scheduled jobs yet.</p>
      <p class="hint">Add via <code>/schedule</code> in the supervisor REPL until the Schedule action lands here.</p>`;
    return;
  }
  body.innerHTML = `<pre class="board-pre">${escapeHtml(JSON.stringify(data.jobs, null, 2))}</pre>`;
}

// ── Generic building views ────────────────────────────────────────────────

// ── Barracks views ────────────────────────────────────────────────────────

async function renderRoleList(body: HTMLElement): Promise<void> {
  const [workers, agents] = await Promise.all([fetchWorkers(), fetchAgents()]);
  if (workers.length === 0 && agents.length === 0) {
    body.innerHTML = `<p class="empty">No agents found.
      Pane-map: <code>.octobots/.pane-map</code>.
      Installed agents: <code>.claude/agents/</code>.</p>`;
    return;
  }
  const active = new Set(workers.map((w) => w.role));
  const installedOnly = agents.filter((a) => !active.has(a.name));
  body.innerHTML = `
    ${workers.length ? `
      <p class="hint">Active workers (in <code>.pane-map</code>):</p>
      <ul class="worker-list">${workers.map((w) => `
        <li>
          <img class="worker-avatar" src="${avatarForRole(w.role)}" alt="" />
          <strong>${escapeHtml(w.role)}</strong>
          <span>${escapeHtml(w.pane)}</span>
        </li>`).join("")}</ul>
    ` : ""}
    ${installedOnly.length ? `
      <p class="hint" style="margin-top: 12px">Installed but not active:</p>
      <ul class="worker-list worker-list-dim">${installedOnly.map((a) => `
        <li>
          <img class="worker-avatar" src="${avatarForRole(a.name)}" alt="" />
          <strong>${escapeHtml(a.name)}</strong>
          <span>idle · .claude/agents/</span>
        </li>`).join("")}</ul>
    ` : ""}
  `;
}

async function renderRoleAdd(body: HTMLElement): Promise<void> {
  const [workers, agents] = await Promise.all([fetchWorkers(), fetchAgents()]);
  const active = new Set(workers.map((w) => w.role));
  const candidates = agents.filter((a) => !active.has(a.name));
  body.innerHTML = `
    <p class="hint">Add an agent to the team.</p>
    <form id="role-add-form" class="role-form">
      <input id="role-add-name" type="text" placeholder="name or owner/repo[@ref]"
             autocomplete="off" list="role-add-suggestions">
      <button type="submit">Add</button>
    </form>
    <datalist id="role-add-suggestions">
      ${candidates.map((a) => `<option value="${escapeHtml(a.name)}">`).join("")}
    </datalist>
    ${candidates.length ? `
      <p class="hint" style="margin-top: 12px">Installed locally:</p>
      <ul class="role-chips">${candidates.map((a) =>
        `<li><button type="button" class="chip" data-role-name="${escapeHtml(a.name)}">${escapeHtml(a.name)}</button></li>`).join("")}</ul>
    ` : ""}
    <p id="role-add-result" class="role-result"></p>
  `;
  const form = body.querySelector<HTMLFormElement>("#role-add-form")!;
  const input = body.querySelector<HTMLInputElement>("#role-add-name")!;
  const result = body.querySelector<HTMLParagraphElement>("#role-add-result")!;
  const submit = async (name: string) => {
    if (!name.trim()) return;
    result.textContent = `Sending /role add ${name}…`;
    try {
      await sendSupervisorCommand(`/role add ${name.trim()}`);
      result.textContent = `✓ Queued: /role add ${name}`;
      input.value = "";
    } catch (e) {
      result.textContent = `✗ ${(e as Error).message}`;
    }
  };
  form.addEventListener("submit", (e) => { e.preventDefault(); void submit(input.value); });
  body.querySelectorAll<HTMLButtonElement>("button.chip").forEach((b) => {
    b.addEventListener("click", () => void submit(b.dataset.roleName ?? ""));
  });
}

async function renderRoleRemove(body: HTMLElement): Promise<void> {
  await renderRoleClickList(body, "remove", "Remove an active worker (kills its pane).");
}

async function renderRoleClone(body: HTMLElement): Promise<void> {
  await renderRoleClickList(body, "clone", "Clone an active worker with its own isolated workspace.");
}

async function renderRoleRestart(body: HTMLElement): Promise<void> {
  // Restart supports the special "all" target as well as named workers.
  await renderRoleClickList(
    body, "restart",
    "Restart a worker (exit + relaunch). Pick `all` to cycle every worker.",
    /* includeAll */ true,
  );
}

async function renderRoleClickList(
  body: HTMLElement,
  verb: "remove" | "clone" | "restart",
  hint: string,
  includeAll = false,
): Promise<void> {
  const workers = await fetchWorkers();
  if (workers.length === 0 && !includeAll) {
    body.innerHTML = `<p class="empty">No active workers to ${verb}.</p>`;
    return;
  }
  const chips = workers.map((w) =>
    `<li><button type="button" class="chip chip-${verb}"
      data-role-name="${escapeHtml(w.role)}">${escapeHtml(w.role)}</button></li>`);
  if (includeAll) {
    chips.unshift(
      `<li><button type="button" class="chip chip-${verb}"
        data-role-name="all">all</button></li>`,
    );
  }
  body.innerHTML = `
    <p class="hint">${escapeHtml(hint)} One click — one command.</p>
    <ul class="role-chips">${chips.join("")}</ul>
    <p id="role-${verb}-result" class="role-result"></p>
  `;
  const result = body.querySelector<HTMLParagraphElement>(`#role-${verb}-result`)!;
  body.querySelectorAll<HTMLButtonElement>("button.chip").forEach((b) => {
    b.addEventListener("click", async () => {
      const name = b.dataset.roleName ?? "";
      b.disabled = true;
      result.textContent = `Sending /role ${verb} ${name}…`;
      try {
        await sendSupervisorCommand(`/role ${verb} ${name}`);
        result.textContent = `✓ Queued: /role ${verb} ${name}`;
      } catch (e) {
        b.disabled = false;
        result.textContent = `✗ ${(e as Error).message}`;
      }
    });
  });
}

// ── Monastery views ──────────────────────────────────────────────────────
//
// These are minimal stubs so the action dispatch compiles. Full UI for
// skill install / attach is the next iteration's work.

async function renderSkillInstall(body: HTMLElement): Promise<void> {
  body.innerHTML = `
    <p class="hint">Install a new skill from a GitHub repo. Runs <code>/skill add &lt;owner/repo&gt;</code>.</p>
    <form class="role-form" id="skill-install-form">
      <input type="text" id="skill-install-input" placeholder="owner/repo" autocomplete="off" required />
      <button type="submit" class="role-form-submit">Install</button>
    </form>
    <p id="skill-install-result" class="role-result"></p>
  `;
  const form = body.querySelector<HTMLFormElement>("#skill-install-form")!;
  const input = body.querySelector<HTMLInputElement>("#skill-install-input")!;
  const result = body.querySelector<HTMLParagraphElement>("#skill-install-result")!;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const repo = input.value.trim();
    if (!repo) return;
    result.textContent = `Sending /skill add ${repo}…`;
    try {
      await sendSupervisorCommand(`/skill add ${repo}`);
      result.textContent = `✓ Queued: /skill add ${repo}`;
      input.value = "";
    } catch (err) {
      result.textContent = `✗ ${(err as Error).message}`;
    }
  });
}

async function renderSkillAttach(body: HTMLElement): Promise<void> {
  const [workers, agents, skills] = await Promise.all([
    fetchWorkers(), fetchAgents(), fetchSkills(),
  ]);
  if (workers.length === 0 || skills.length === 0) {
    body.innerHTML = `<p class="empty">Need at least one active worker and one installed skill.</p>`;
    return;
  }
  // Build a quick lookup: role → set of currently-attached skill names.
  const attached = new Map<string, Set<string>>();
  for (const a of agents) {
    attached.set(a.name, new Set(a.skills ?? []));
  }

  const roleOpts = [`<option value="all">all roles</option>`]
    .concat(workers.map((w) =>
      `<option value="${escapeHtml(w.role)}">${escapeHtml(w.role)}</option>`))
    .join("");

  body.innerHTML = `
    <p class="hint">Attach a skill. Picks a worker, then click a free skill below to attach.
      Runs <code>/skill &lt;role&gt; &lt;skill&gt;</code>.</p>
    <form class="role-form skill-attach-form" id="skill-attach-form">
      <label class="role-form-label">Worker
        <select id="skill-attach-role" class="role-form-select">${roleOpts}</select>
      </label>
      <p id="skill-attach-summary" class="skill-summary"></p>
    </form>
    <ul id="skill-attach-grid" class="skill-grid"></ul>
    <p id="skill-attach-result" class="role-result"></p>
  `;

  const roleSel = body.querySelector<HTMLSelectElement>("#skill-attach-role")!;
  const grid = body.querySelector<HTMLUListElement>("#skill-attach-grid")!;
  const summary = body.querySelector<HTMLParagraphElement>("#skill-attach-summary")!;
  const result = body.querySelector<HTMLParagraphElement>("#skill-attach-result")!;

  const renderGrid = () => {
    const role = roleSel.value;
    const attachedSet = role === "all" ? null : (attached.get(role) ?? new Set<string>());
    const count = attachedSet ? attachedSet.size : 0;
    const free = attachedSet ? skills.length - count : skills.length;
    summary.innerHTML = role === "all"
      ? `<strong>${skills.length}</strong> installed skill(s) available across all roles.`
      : `<strong>${count}</strong> attached · <strong>${free}</strong> available for <em>${escapeHtml(role)}</em>.`;
    grid.innerHTML = skills.map((s) => {
      const isAttached = attachedSet?.has(s.name) ?? false;
      const cls = isAttached ? "skill-chip skill-chip-attached" : "skill-chip skill-chip-free";
      const aria = isAttached ? "already attached" : "click to attach";
      return `
        <li>
          <button type="button" class="${cls}"
            data-skill="${escapeHtml(s.name)}"
            aria-label="${aria}"
            ${isAttached || role === "all" ? "disabled" : ""}>
            <span class="skill-chip-badge">${isAttached ? "✓" : "+"}</span>
            <span class="skill-chip-name">${escapeHtml(s.name)}</span>
          </button>
        </li>`;
    }).join("");
    grid.querySelectorAll<HTMLButtonElement>("button.skill-chip-free").forEach((b) => {
      b.addEventListener("click", async () => {
        const skill = b.dataset.skill ?? "";
        const r = roleSel.value;
        if (r === "all" || !skill) return;
        b.disabled = true;
        result.textContent = `Sending /skill ${r} ${skill}…`;
        try {
          await sendSupervisorCommand(`/skill ${r} ${skill}`);
          result.textContent = `✓ Queued: /skill ${r} ${skill}`;
          // Optimistically mark as attached so the UI reflects intent.
          (attached.get(r) ?? attached.set(r, new Set()).get(r)!).add(skill);
          renderGrid();
        } catch (err) {
          b.disabled = false;
          result.textContent = `✗ ${(err as Error).message}`;
        }
      });
    });
  };

  roleSel.addEventListener("change", renderGrid);
  renderGrid();
}

async function renderMcp(body: HTMLElement): Promise<void> {
  const servers = await fetchMcpServers();
  if (servers.length === 0) {
    body.innerHTML = `<p class="empty">No MCP servers configured in <code>.mcp.json</code>.</p>`;
    return;
  }
  body.innerHTML = `<ul>${servers.map((s) => `
    <li>
      <strong>${escapeHtml(s.name)}</strong>
      <span>${escapeHtml(s.command ?? s.url ?? "")}</span>
    </li>
  `).join("")}</ul>`;
}

// ── Helpers ───────────────────────────────────────────────────────────────

interface PendingTask {
  id: string;
  sender: string;
  recipient: string;
  content_preview: string;
  status: string;
  created_at: number;
  updated_at: number;
}

async function fetchPending(): Promise<PendingTask[]> {
  const r = await fetch(`${HTTP_BASE}/supervisor/tasks`);
  if (!r.ok) throw new Error(`/supervisor/tasks → ${r.status}`);
  return ((await r.json()) as { tasks: PendingTask[] }).tasks;
}

function renderStub(_title: string, msg: string): string {
  return `<p class="empty">${escapeHtml(msg)}</p>
    <p class="hint">Will appear here when implemented.</p>`;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`element #${id} not found`);
  return el as T;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Suppress an unused import the TS strict mode would flag.
export type _Ensure = BuildingKind;
