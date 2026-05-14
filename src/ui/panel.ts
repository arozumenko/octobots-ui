// Right-side DOM panel. Two distinct components:
//   1. Hero party frame — list of role portraits + selected hero's current task.
//   2. Chat window — global aggregated message log of all roles.

import { sendMessage } from "../api";
import { avatarForRole, colorForRole } from "../heroAvatar";
import type { SessionStore } from "../state";
import type { Session, SessionTask } from "../types";

const HEROES_PANEL_EL = "heroes-panel";
const CHAT_PANEL_EL = "chat-panel";
const PANEL_RESIZER_EL = "panel-resizer";
const ROLE_LIST_EL = "role-list";
const CHAT_TARGET_EL = "chat-target";
const CHAT_CLEAR_EL = "chat-clear";
const RECENT_LIST_EL = "recent-tasks-list";
const SEND_FORM_EL = "send-form";
const SEND_INPUT_EL = "send-input";

const CHAT_WIDTH_KEY = "octobots-chat-width";
const CHAT_MIN_WIDTH = 280;
const CHAT_MAX_WIDTH_RATIO = 0.85;
// Minimum canvas area kept clear for the building modal (which is ~768 px
// wide). If chat would push beyond `window − MIN_MODAL_AREA`, it stops.
const MIN_MODAL_AREA = 820;

function chatMaxWidth(): number {
  return Math.max(
    CHAT_MIN_WIDTH,
    Math.min(
      window.innerWidth - MIN_MODAL_AREA,
      window.innerWidth * CHAT_MAX_WIDTH_RATIO,
    ),
  );
}

export function mountPanel(store: SessionStore): void {
  const heroesPanel = byId<HTMLElement>(HEROES_PANEL_EL);
  const roleList = byId<HTMLElement>(ROLE_LIST_EL);

  store.onChange((sessions) => {
    renderRoleList(roleList, sessions, store);
    heroesPanel.dataset.empty = sessions.length === 0 ? "true" : "false";
    renderChat(sessions, store.getSelected()?.role ?? null);
  });

  store.onSelect((role) => {
    renderRoleList(roleList, store.snapshot(), store);
    const sess = role ? store.get(role) ?? null : null;
    updateSendForm(sess);
    renderChat(store.snapshot(), role);
  });

  // Clear-filter button in the chat header drops the role selection.
  byId<HTMLButtonElement>(CHAT_CLEAR_EL).addEventListener("click", () => {
    store.select(null);
  });

  wireSendForm(store);
  wireChatResizer();
  wireChatPositioning();
}

// Drag-to-resize the chat panel from its left edge. Width persists across
// reloads via localStorage; clamped so the chat can't fully cover the map.
// Also publishes the current chat width as a CSS variable so things like
// the building modal can fit themselves into the remaining canvas area.
function wireChatResizer(): void {
  const chat = byId<HTMLElement>(CHAT_PANEL_EL);
  const handle = byId<HTMLElement>(PANEL_RESIZER_EL);

  const publishWidth = () => {
    document.documentElement.style.setProperty(
      "--chat-width", `${chat.offsetWidth}px`,
    );
  };

  const saved = Number(localStorage.getItem(CHAT_WIDTH_KEY));
  if (saved >= CHAT_MIN_WIDTH) {
    chat.style.width = `${Math.min(saved, chatMaxWidth())}px`;
  }
  requestAnimationFrame(publishWidth);

  let dragStartX = 0;
  let dragStartW = 0;
  let dragging = false;

  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    const dx = dragStartX - e.clientX;          // dragging left → positive
    const next = Math.max(CHAT_MIN_WIDTH, Math.min(chatMaxWidth(), dragStartW + dx));
    chat.style.width = `${Math.round(next)}px`;
    publishWidth();
  };

  const onUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove("dragging");
    handle.releasePointerCapture(e.pointerId);
    document.body.style.cursor = "";
    localStorage.setItem(CHAT_WIDTH_KEY, String(chat.offsetWidth));
    publishWidth();
  };

  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    dragStartX = e.clientX;
    dragStartW = chat.offsetWidth;
    dragging = true;
    handle.classList.add("dragging");
    handle.setPointerCapture(e.pointerId);
    document.body.style.cursor = "ew-resize";
  });
  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
  handle.addEventListener("pointercancel", onUp);

  window.addEventListener("resize", () => {
    const maxW = chatMaxWidth();
    if (chat.offsetWidth > maxW) {
      chat.style.width = `${Math.round(maxW)}px`;
      localStorage.setItem(CHAT_WIDTH_KEY, String(chat.offsetWidth));
    }
    publishWidth();
  });
}

// Chat-panel `top` follows the bottom edge of the heroes-panel so they
// stay stacked even as the hero list grows/shrinks. ResizeObserver keeps
// the link live; window resize fires it too.
function wireChatPositioning(): void {
  const heroes = byId<HTMLElement>(HEROES_PANEL_EL);
  const chat = byId<HTMLElement>(CHAT_PANEL_EL);
  const GAP = 10;
  const update = () => {
    const rect = heroes.getBoundingClientRect();
    chat.style.top = `${Math.round(rect.bottom + GAP)}px`;
  };
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(update).observe(heroes);
  }
  window.addEventListener("resize", update);
  // Initial placement runs after first paint so heroes-panel has a size.
  requestAnimationFrame(update);
}

function renderRoleList(el: HTMLElement, sessions: Session[], store: SessionStore): void {
  el.innerHTML = "";
  const selected = store.getSelected()?.role;
  for (const sess of sessions) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "hero-card";
    if (sess.role === selected) card.classList.add("selected");
    const working = !!sess.current_task_id;
    if (working) card.classList.add("working");
    const color = colorForRole(sess.role);
    card.style.setProperty("--hero-color", `var(--faction-${color})`);
    const pillLabel = working ? "in Progress" : "idle";
    const pillClass = working ? "pill-working" : "pill-idle";
    card.innerHTML = `
      <span class="hero-card-info">
        <span class="hero-card-name">${escapeHtml(sess.role)}</span>
        <span class="hero-card-pill ${pillClass}">${pillLabel}</span>
      </span>
      <span class="hero-card-portrait">
        <img class="hero-card-avatar" src="${avatarForRole(sess.role)}" alt="" draggable="false" />
      </span>
    `;
    // Click toggles selection — clicking the already-selected hero clears
    // the chat filter.
    card.addEventListener("click", () => {
      const current = store.getSelected()?.role;
      store.select(current === sess.role ? null : sess.role);
    });
    el.appendChild(card);
  }
}

// Chat log. With `filterRole === null` it aggregates tasks from every
// session (global view). With a role selected, it filters to lines where
// that role is either the recipient OR the sender — bidirectional thread
// for the selected hero. Auto-scroll stays pinned to the bottom.
function renderChat(sessions: Session[], filterRole: string | null): void {
  type Line = { role: string; task: SessionTask };
  const lines: Line[] = [];
  for (const s of sessions) {
    for (const t of s.tasks) {
      if (filterRole && s.role !== filterRole && t.sender !== filterRole) continue;
      lines.push({ role: s.role, task: t });
    }
  }
  // Oldest → newest by completion (or start) timestamp.
  lines.sort((a, b) => {
    const ta = a.task.ended_at ?? a.task.started_at;
    const tb = b.task.ended_at ?? b.task.started_at;
    return ta - tb;
  });
  const tail = lines.slice(-80);

  const ul = byId<HTMLElement>(RECENT_LIST_EL);
  const wasPinned = isScrolledToBottom(ul);
  ul.innerHTML = "";
  for (const { role, task } of tail) {
    const li = document.createElement("li");
    li.className = `chat-line chat-status-${task.status}`;
    const ts = task.ended_at ?? task.started_at;
    // Sender → recipient — colour the role tag by the recipient (who the
    // line is about), matching the party frame ring colour for that hero.
    li.style.setProperty("--chat-sender-color", `var(--faction-${colorForRole(role)})`);
    const showSender = task.sender && task.sender !== role;
    li.innerHTML = `
      <span class="chat-time">${formatTime(ts)}</span>
      <span class="chat-sender">[${escapeHtml(role)}]</span>${
      showSender ? ` <span class="chat-from">← ${escapeHtml(task.sender)}</span>` : ""
    }
      <span class="chat-text">${escapeHtml(task.prompt_preview)}</span>${
      task.status !== "done"
        ? ` <span class="chat-tag chat-tag-${task.status}">${task.status}</span>`
        : ""
    }
    `;
    ul.appendChild(li);
  }
  if (wasPinned) ul.scrollTop = ul.scrollHeight;
}

function updateSendForm(sess: Session | null): void {
  const input = byId<HTMLInputElement>(SEND_INPUT_EL);
  const form = byId<HTMLFormElement>(SEND_FORM_EL);
  const button = form.querySelector("button") as HTMLButtonElement | null;
  const target = byId<HTMLElement>(CHAT_TARGET_EL);
  const clear = byId<HTMLButtonElement>(CHAT_CLEAR_EL);
  if (sess) {
    input.disabled = false;
    if (button) button.disabled = false;
    input.placeholder = `message ${sess.role}…`;
    target.textContent = sess.role;
    target.style.setProperty("--chat-sender-color", `var(--faction-${colorForRole(sess.role)})`);
    target.classList.add("active");
    clear.hidden = false;
    input.focus();
  } else {
    input.disabled = true;
    if (button) button.disabled = true;
    input.placeholder = "select a hero to message…";
    target.textContent = "all";
    target.classList.remove("active");
    clear.hidden = true;
  }
}

function isScrolledToBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 16;
}

function formatTime(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function wireSendForm(store: SessionStore): void {
  const form = byId<HTMLFormElement>(SEND_FORM_EL);
  const input = byId<HTMLInputElement>(SEND_INPUT_EL);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const role = store.getSelected()?.role;
    const content = input.value.trim();
    if (!role || !content) return;
    const button = form.querySelector("button");
    if (button) button.disabled = true;
    try {
      await sendMessage(role, content);
      input.value = "";
    } catch (e) {
      console.warn("send failed:", e);
      const originalPlaceholder = input.placeholder;
      input.placeholder = `send failed — ${(e as Error).message}`;
      setTimeout(() => { input.placeholder = originalPlaceholder; }, 3000);
    } finally {
      if (button) button.disabled = false;
      input.focus();
    }
  });
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`element #${id} not found`);
  return el as T;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}
