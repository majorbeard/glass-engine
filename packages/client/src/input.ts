// Mouse, keyboard, touch, scroll and clipboard input. See GlassClient (index.ts) for the public API.

import type { ClientCore } from "./core";
import * as drops from "./drops";
import * as transport from "./transport";
import { MOUSE_BATCH_INTERVAL_MS, MOUSE_BATCH_TOLERANCE_MS } from "./internal";
import type { KeyEvent, MouseButton, TouchDispatchType, TouchPoint } from "./types";

// See GlassClient.mouseMove.
// Moves go on the unordered channel with no retransmits: a move is an
// absolute position, so a lost one is replaced by the next, and on the
// ordered channel one lost packet would hold every later input behind its
// retransmit. At most one move is sent per 16 ms window; a move inside the
// window waits for the window's end, so the last position of a pointer that
// stops is always sent.
export function mouseMove(c: ClientCore, src: string, x: number, y: number, dragging: boolean): void {
  if (!drops.allowed(c, src, "mousemove")) return;
  // A pointer moving onto another source drops the moves queued for the
  // first, so neither gets the other's position.
  if (c.mouseEventQueue.length > 0 && c.mouseEventQueue[0]!.src !== src) c.mouseEventQueue = [];
  if (dragging) {
    // A drag's first move in a window goes at once.
    const now = Date.now();
    if (now - c.lastMouseSendTime >= MOUSE_BATCH_INTERVAL_MS - MOUSE_BATCH_TOLERANCE_MS) {
      transport.sendInputFast(c, "mousemove", { x, y, dragging: true }, src);
      c.lastMouseSendTime = now;
      c.mouseEventQueue = [];
      return;
    }
  }
  c.mouseEventQueue.push({ x, y, dragging, src });
  if (c.mouseEventQueue.length > 3) c.mouseEventQueue.shift();
  if (c.mouseBatchTimer === null) startMouseBatching(c);
}

export function startMouseBatching(c: ClientCore): void {
  c.mouseBatchTimer = setInterval(() => {
    // Stop while there's nothing to send; the next move restarts it, so an
    // idle pointer costs no timer wakeups.
    if (c.mouseEventQueue.length === 0) {
      if (c.mouseBatchTimer !== null) clearInterval(c.mouseBatchTimer);
      c.mouseBatchTimer = null;
      return;
    }
    const now = Date.now();
    if (now - c.lastMouseSendTime < MOUSE_BATCH_INTERVAL_MS - MOUSE_BATCH_TOLERANCE_MS) return;
    const latest = c.mouseEventQueue[c.mouseEventQueue.length - 1]!;
    transport.sendInputFast(c, "mousemove", {
      x: latest.x,
      y: latest.y,
      dragging: latest.dragging,
    }, latest.src);
    c.lastMouseSendTime = now;
    c.mouseEventQueue = [];
  }, MOUSE_BATCH_INTERVAL_MS);
}

// A button press or release carries its own position, so a move still
// waiting for its window is dropped: sent after, it would land after the
// press or release.
function dropQueuedMoves(c: ClientCore): void {
  c.mouseEventQueue = [];
}

// See GlassClient.mouseDown.
export function mouseDown(c: ClientCore, src: string, x: number, y: number, button: MouseButton = "left", modifiers = 0, clickCount = 1): void {
  if (!drops.allowed(c, src, "mousedown")) return;
  dropQueuedMoves(c);
  flushScroll(c);
  transport.sendInput(c, "mousedown", { x, y, button, modifiers, clickCount }, src);
}

// See GlassClient.mouseUp.
export function mouseUp(c: ClientCore, src: string, x: number, y: number, button: MouseButton = "left", modifiers = 0, clickCount = 1): void {
  if (!drops.allowed(c, src, "mouseup")) return;
  dropQueuedMoves(c);
  flushScroll(c);
  transport.sendInput(c, "mouseup", { x, y, button, modifiers, clickCount }, src);
}

// See GlassClient.scroll.
//
// Scroll goes on the reliable channel: a delta is relative, so a lost one
// would be scroll distance gone. To keep that channel's packets few, the
// first scroll in a 16 ms window goes at once and the rest of the window's
// deltas are summed and sent at its end. A scroll with another source or
// other modifiers sends the sum so far first.
export function scroll(c: ClientCore, src: string, deltaY: number, deltaX = 0, modifiers = 0): void {
  if (!drops.allowed(c, src, "scroll")) return;
  const p = c.scrollPending;
  if (p && (p.src !== src || p.modifiers !== modifiers)) flushScroll(c);
  const now = Date.now();
  if (!c.scrollPending && now - c.lastScrollSendTime >= MOUSE_BATCH_INTERVAL_MS - MOUSE_BATCH_TOLERANCE_MS) {
    transport.sendInput(c, "scroll", { deltaY, deltaX, modifiers }, src);
    c.lastScrollSendTime = now;
    return;
  }
  if (c.scrollPending) {
    c.scrollPending.deltaY += deltaY;
    c.scrollPending.deltaX += deltaX;
    return;
  }
  c.scrollPending = { src, deltaY, deltaX, modifiers };
  const wait = Math.max(0, MOUSE_BATCH_INTERVAL_MS - (now - c.lastScrollSendTime));
  c.scrollTimer = c.timeout(() => {
    c.scrollTimer = null;
    flushScroll(c);
  }, wait);
}

// flushScroll sends the deltas summed so far, if any.
export function flushScroll(c: ClientCore): void {
  if (c.scrollTimer !== null) {
    c.clearTimeoutTracked(c.scrollTimer);
    c.scrollTimer = null;
  }
  const p = c.scrollPending;
  if (!p) return;
  c.scrollPending = null;
  transport.sendInput(c, "scroll", { deltaY: p.deltaY, deltaX: p.deltaX, modifiers: p.modifiers }, p.src);
  c.lastScrollSendTime = Date.now();
}

// See GlassClient.setViewport.
export function setViewport(c: ClientCore, src: string, width: number, height: number): void {
  if (!drops.allowed(c, src, "set_viewport")) return;
  transport.sendInput(c, "set_viewport", { width, height }, src);
}

// See GlassClient.copyText.
export function copyText(c: ClientCore, src: string): void {
  if (!drops.allowed(c, src, "copy_text")) return;
  transport.sendInput(c, "copy_text", {}, src);
}

// See GlassClient.pasteText.
export function pasteText(c: ClientCore, src: string, text: string): void {
  if (!drops.allowed(c, src, "paste_text")) return;
  transport.sendInput(c, "paste_text", { text }, src);
}

// See GlassClient.answerDialog.
export function answerDialog(c: ClientCore, src: string, accept: boolean, text?: string): void {
  if (!drops.allowed(c, src, "dialog_answer")) return;
  transport.sendInput(c, "dialog_answer", text === undefined ? { accept } : { accept, text }, src);
}

// See GlassClient.controlPlayback.
export function controlPlayback(c: ClientCore, src: string, action: "play" | "pause" | "seek", positionMs?: number): void {
  if (!drops.allowed(c, src, "playback")) return;
  transport.sendInput(c, "playback", positionMs === undefined ? { action } : { action, positionMs }, src);
}

// See GlassClient.dispatchKeyEvent.
export function dispatchKeyEvent(c: ClientCore, src: string, keyEvent: KeyEvent): void {
  const modifiers =
    (keyEvent.altKey ? 1 : 0) |
    (keyEvent.ctrlKey ? 2 : 0) |
    (keyEvent.metaKey ? 4 : 0) |
    (keyEvent.shiftKey ? 8 : 0);
  if (!drops.allowed(c, src, keyEvent.type)) return;
  transport.sendInput(c, keyEvent.type, {
    key: keyEvent.key,
    code: keyEvent.code,
    modifiers,
  }, src);
}

// See GlassClient.dispatchTouch.
export function dispatchTouch(
  c: ClientCore,
  src: string,
  type: TouchDispatchType,
  points: TouchPoint[],
  gestureId: number,
  moveCount?: number
): void {
  if (!drops.allowed(c, src, type)) return;
  const data =
    moveCount !== undefined ? { points, gestureId, moveCount } : { points, gestureId };
  if (type === "touchmove") {
    transport.sendInputFast(c, type, data, src);
  } else {
    transport.sendInput(c, type, data, src);
  }
}
