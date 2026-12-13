// Connecting, retrying, the disconnected grace, and teardown. See
// GlassClient (index.ts) for the public API, including what a page unload
// does to the session (nothing: it is held for a reconnect).

import type { ClientCore, Ending } from "./core";
import * as transport from "./transport";
import * as mic from "./mic";
import * as handoff from "./handoff";
import { stopRepairWait } from "./repair_wait";
import * as publish from "./publish";
import {
  CLOSE_LINK_EXPIRED,
  CLOSE_LINK_REVOKED,
  CLOSE_VIEWER_LIMIT,
  CLOSE_SESSION_NOT_FOUND,
  LINK_EXPIRED_MESSAGE,
  LINK_REVOKED_MESSAGE,
  VIEWER_LIMIT_MESSAGE,
  type GlassCloseCode,
} from "./index";
import { SUPPORTED_PROTOCOL_VERSION, protocolMismatchMessage } from "./protocol_version";
import { DEFAULT_RECONNECT_DELAYS_MS, SESSION_NOT_FOUND_MESSAGE, SIGNALING_TIMEOUT_MS, PEER_TIMEOUT_MS, DISCONNECTED_GRACE_MS } from "./internal";

// Signaling `error` codes after which the session cannot continue, so the
// client closes instead of reconnecting (docs/protocol.md, "error").
const SESSION_OVER_CODES = new Set(["source_failed", "session_not_resumable"]);

// HELLO: the first message of every connection, which says who it
// is; nothing else comes before it (protocol v3).
const HELLO = "hello";

// How long reconnect() waits for its old socket to close. Glass closes its
// end once the old connection's place is held, and only then is the next one
// taken as the same member's; on a dead path that never comes.
const OLD_SOCKET_CLOSE_MS = 3000;

// See GlassClient.connect.
export function connect(c: ClientCore): Promise<void> {
  const connecting = connectLoop(c).finally(() => {
    if (c.connecting === connecting) c.connecting = null;
  });
  c.connecting = connecting;
  return connecting;
}

// See GlassClient.reconnect. It never makes a second connection beside one
// being made: it waits for that one.
export function reconnect(c: ClientCore): Promise<void> {
  if (c.userClosed || c.ended) return Promise.reject(new Error("the client has closed: create a new one"));
  if (!c.connecting && !c.recovery) {
    if (!c.peerConnected) return Promise.reject(new Error("not connected: call connect() first"));
    replaceConnection(c);
  }
  const under = (c.connecting ?? c.recovery)!;
  return new Promise<void>((resolve, reject) => {
    const failed = () => {
      c.whenEnded.delete(failed);
      reject(new Error("the client closed before it reconnected"));
    };
    // disconnect() clears the timers a retry waits on, so its promise may
    // never settle: "closed" does.
    c.whenEnded.add(failed);
    under.then(
      () => {
        if (!c.whenEnded.delete(failed)) return;
        if (c.peerConnected) resolve();
        else reject(new Error("the client did not reconnect"));
      },
      (err) => {
        if (c.whenEnded.delete(failed)) reject(err);
      },
    );
  });
}

// replaceConnection gives up the connection, as if it had dropped, and starts
// the reconnect loop once its socket has closed, whether or not automatic
// reconnects are on.
function replaceConnection(c: ClientCore): void {
  c.supervising = true;
  c.reconnectAttempt = 0;
  c.peerConnected = false;
  let start = () => {};
  // Set before anything is emitted, for a reconnect() called by a listener.
  c.recovery = new Promise<void>((resolve) => (start = resolve)).then(() => reconnectLoop(c));
  const old = c.ws;
  c.emit("disconnected");
  if (c.userClosed) return start();
  // Closes the socket with no code: a drop, not a deliberate leave.
  teardownInternals(c);
  if (!old || old.readyState === 3) return start();
  const gaveUp = setTimeout(start, OLD_SOCKET_CLOSE_MS);
  old.onclose = () => {
    clearTimeout(gaveUp);
    old.onclose = null;
    start();
  };
}

async function connectLoop(c: ClientCore): Promise<void> {
  c.ended = false;
  c.userClosed = false;
  c.reconnectAttempt = 0;
  for (;;) {
    try {
      await establish(c);
      return;
    } catch (err) {
      if (c.serverTerminalError) {
        const ending = c.serverTerminalError;
        c.serverTerminalError = null;
        if (!c.userClosed) c.emit("closed", ending.reason, ending.code);
        throw err;
      }
      reportRefusal(c);
      if (
        c.userClosed ||
        !c.reconnectEnabled ||
        c.reconnectAttempt >= c.maxAttempts
      ) {
        if (!c.userClosed) c.emit("closed", `failed to connect: ${err}`, "connect_failed");
        throw err;
      }
      c.reconnectAttempt++;
      c.emit("reconnecting", c.reconnectAttempt, c.maxAttempts);
      await c.wait(nextDelayMs(c));
      if (c.userClosed) throw new Error("connect aborted");
    }
  }
}

// reportRefusal tells the app why the last attempt failed when Glass refused it for now (its
// viewer limit), so a retry loop is not left unexplained. See docs/protocol.md, close code 4503.
function reportRefusal(c: ClientCore): void {
  const reason = c.refusedReason;
  c.refusedReason = null;
  if (reason && !c.userClosed) c.emit("refused", reason, "viewer_limit");
}

// nextDelayMs is the wait after failed attempt number reconnectAttempt:
// delaysMs[0] after the first, and so on (the first retry after a drop is
// immediate).
export function nextDelayMs(c: ClientCore): number {
  const i = Math.max(0, Math.min(c.reconnectAttempt - 1, c.delaysMs.length - 1));
  return c.delaysMs[i] ?? DEFAULT_RECONNECT_DELAYS_MS[0]!;
}

// One full connection attempt: the socket, hello, this client's offer and
// Glass's answer, the peer connection and its data channels. Resolves
// when the PC reaches "connected"; rejects on any failure/timeout during the
// handshake. Once resolved, a later drop is handled by the state-change
// handlers (ICE restart for a transient PC drop, background full reconnect
// for a lost signaling socket), NOT by rejecting this settled promise.
export function establish(c: ClientCore): Promise<void> {
  teardownInternals(c);
  c.signalingConnected = false;
  c.peerConnected = false;
  c.iceCandidateQueue = [];
  // This attempt's hello says afresh who the connection is and what holds
  // what; the sources stay, so a viewer bound to one keeps it, and hello
  // updates or removes them. A resumed connection keeps its id.
  c._recording = false;
  c._deniedWatch = [];
  c._deniedControl = [];
  for (const st of c.sources.values()) {
    st.holders = [];
    st.floor = null;
    st.dialog = null;
  }

  return new Promise<void>((resolve, reject) => {
    // Settled is this attempt's own: a timer or event of an earlier attempt
    // must never settle a later one, or the reconnect loop waits on a
    // promise nothing will settle. Settling clears both of this attempt's
    // timers for the same reason.
    let settled = false;
    let signalingTimeout: ReturnType<typeof setTimeout> | null = null;
    let peerTimeout: ReturnType<typeof setTimeout> | null = null;
    const fail = (err: Error) => {
      if (settled) return;
      settle(() => reject(err));
      teardownInternals(c);
    };
    c.failAttempt = fail;
    c.offerFailed = false;
    c.awaitingAnswer = false;
    c.offerAgain = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (c.failAttempt === fail) c.failAttempt = null;
      if (signalingTimeout !== null) c.clearTimeoutTracked(signalingTimeout);
      if (peerTimeout !== null) c.clearTimeoutTracked(peerTimeout);
      fn();
    };

    let ws: WebSocket;
    try {
      ws = new WebSocket(c.link);
    } catch (err) {
      settle(() => reject(err));
      return;
    }
    c.ws = ws;

    signalingTimeout = c.timeout(() => {
      if (settled || c.signalingConnected) return;
      settle(() => reject(new Error("signaling connection timed out")));
      teardownInternals(c);
    }, SIGNALING_TIMEOUT_MS);

    peerTimeout = c.timeout(() => {
      if (settled || c.peerConnected) return;
      settle(() => reject(new Error("peer connection timed out")));
      teardownInternals(c);
    }, PEER_TIMEOUT_MS);

    ws.onopen = () => {
      c.signalingConnected = true;
      if (signalingTimeout !== null) c.clearTimeoutTracked(signalingTimeout);
    };

    ws.onmessage = async (event) => {
      try {
        const signal = JSON.parse(event.data);
        if (signal.type === "error") {
          // Only a code that says the session is over ends it; any other
          // error is a report, and the session (or its reconnect) goes on.
          const reason: string = signal.error || "server reported an error";
          const code: string | undefined = typeof signal.code === "string" ? signal.code : undefined;
          // Not an error: the connection goes on without one picture.
          if (code === "codec_unsupported" && typeof signal.source === "string") {
            c.emit("codecUnsupported", signal.source, String(signal.codec ?? ""));
            return;
          }
          // Glass took the last offer and takes no more: no answer is coming.
          if (code === "negotiation_failed") transport.engineCannotAnswer(c);
          if (code && SESSION_OVER_CODES.has(code)) {
            c.sessionGone = { reason, code: code as GlassCloseCode };
            c.serverTerminalError = c.sessionGone;
          }
          c.emit("error", reason, code);
          return;
        }
        // hello comes first, with the protocol version and the engine's ICE
        // servers (each reconnect brings a fresh TURN credential): a client
        // that joined by link alone learns here whether it speaks the
        // engine's contract, and refuses one it doesn't before anything else.
        if (signal.type === HELLO && !c.pc) {
          const version = typeof signal.protocolVersion === "number" ? signal.protocolVersion : 1;
          if (version !== SUPPORTED_PROTOCOL_VERSION) {
            c.sessionGone = { reason: protocolMismatchMessage(version), code: "protocol_mismatch" };
            c.serverTerminalError = c.sessionGone;
            // 1000: a deliberate leave, so Glass holds nothing for a reconnect.
            ws.close(1000, "protocol mismatch");
            settle(() => reject(new Error(c.sessionGone!.reason)));
            return;
          }
          if (Array.isArray(signal.iceServers)) c.serverIceServers = signal.iceServers;
          transport.initPeerConnection(c, () => {
            // onConnected for this attempt
            settle(() => resolve());
          });
        }
        if (c.pc) {
          await transport.handleSignal(c, signal);
        }
      } catch (err) {
        settle(() => reject(err as Error));
      }
    };

    ws.onerror = () => {
      if (c.peerConnected) {
        onTerminalDrop(c);
      } else {
        settle(() => reject(new Error("signaling socket error")));
      }
    };

    ws.onclose = (event) => {
      c.signalingConnected = false;
      const final: Record<number, Ending> = {
        [CLOSE_SESSION_NOT_FOUND]: { reason: SESSION_NOT_FOUND_MESSAGE, code: "session_not_found" },
        [CLOSE_LINK_EXPIRED]: { reason: LINK_EXPIRED_MESSAGE, code: "link_expired" },
        [CLOSE_LINK_REVOKED]: { reason: LINK_REVOKED_MESSAGE, code: "link_revoked" },
      };
      const gone = event?.code === undefined ? undefined : final[event.code];
      if (gone) {
        c.sessionGone = gone;
        c.serverTerminalError = gone;
      }
      if (c.peerConnected) {
        onTerminalDrop(c);
      } else {
        if (event?.code === CLOSE_VIEWER_LIMIT) c.refusedReason = VIEWER_LIMIT_MESSAGE;
        settle(() => reject(new Error(c.sessionGone?.reason ?? c.refusedReason ?? "signaling socket closed")));
      }
    };
  });
}

// Arm the give-up timer for a peer connection that just went "disconnected".
// If it hasn't recovered by the time this fires, fall back to a full
// reconnect (onTerminalDrop -> reconnectLoop -> establish), which resumes the
// SAME backend session - the server holds it open, streaming paused, for its
// reconnect grace, so page state survives.
//
// This deliberately replaces a client-side ICE restart. That path generated a
// fresh offer and sent it over signaling, but the backend's signaling loop has
// no "offer" case at all - it logged "unknown signaling message type" and did
// nothing. The client was left in have-local-offer forever, and because the
// old code guarded on signalingState === "stable", every subsequent state
// change returned early WITHOUT falling back to onTerminalDrop() - so the
// reconnect machinery never ran and the session hung permanently with a live
// signaling socket. A dead socket was always recoverable (ws.onclose ->
// onTerminalDrop); the unrecoverable case was media-path-only failure with
// signaling intact: NAT rebind, TURN switch, mobile network handover.
export function scheduleDisconnectedGrace(c: ClientCore): void {
  if (c.disconnectedGraceTimer !== null) return; // already armed
  c.disconnectedGraceTimer = c.timeout(() => {
    c.disconnectedGraceTimer = null;
    const state = c.pc?.connectionState;
    // Recheck rather than trusting the state at arm time - it may have gone
    // back to "connected" without us (that handler cancels this timer, but a
    // race between the callback firing and being cleared is cheap to cover).
    if (state === "disconnected" || state === "failed") {
      onTerminalDrop(c);
    }
  }, DISCONNECTED_GRACE_MS);
}

export function cancelDisconnectedGrace(c: ClientCore): void {
  if (c.disconnectedGraceTimer === null) return;
  c.clearTimeoutTracked(c.disconnectedGraceTimer);
  c.disconnectedGraceTimer = null;
}

// A terminal drop (signaling socket lost, or PC closed) after having been
// connected. Emit "disconnected", then run a background reconnect loop to the
// same session unless disabled/aborted.
export function onTerminalDrop(c: ClientCore): void {
  if (c.userClosed) return;
  if (!c.peerConnected && c.supervising) return; // already recovering
  c.peerConnected = false;
  c.emit("disconnected");
  teardownInternals(c);
  if (c.serverTerminalError) {
    // The server already told us this session is gone for good (fatal
    // source error, clean Close - not held for reconnect). Retrying the
    // same session ID via reconnectLoop can never succeed here, so skip
    // straight to "closed" instead of burning through maxAttempts first.
    const ending = c.serverTerminalError;
    c.serverTerminalError = null;
    c.emit("closed", ending.reason, ending.code);
    return;
  }
  if (!c.reconnectEnabled) {
    c.emit("closed", "connection lost", "connection_lost");
    return;
  }
  if (c.supervising) return;
  c.supervising = true;
  c.reconnectAttempt = 0;
  c.recovery = reconnectLoop(c);
}

export async function reconnectLoop(c: ClientCore): Promise<void> {
  try {
    for (;;) {
      if (c.userClosed) return;
      c.reconnectAttempt++;
      if (c.reconnectAttempt > c.maxAttempts) {
        c.emit("closed", "reconnection attempts exhausted", "reconnect_exhausted");
        return;
      }
      c.emit("reconnecting", c.reconnectAttempt, c.maxAttempts);
      try {
        await establish(c);
        return; // reconnected; "connected" already emitted
      } catch {
        if (c.sessionGone) {
          c.serverTerminalError = null;
          c.emit("closed", c.sessionGone.reason, c.sessionGone.code);
          return;
        }
        reportRefusal(c);
        await c.wait(nextDelayMs(c));
      }
    }
  } finally {
    c.supervising = false;
    c.recovery = null;
  }
}

// See GlassClient.disconnect.
export function disconnect(c: ClientCore): void {
  if (c.userClosed) return;
  c.userClosed = true;
  for (const t of c.pendingTimeouts) clearTimeout(t);
  c.pendingTimeouts.clear();
  teardownInternals(c);
  if (c.ws) {
    try {
      c.ws.close(1000, "client disconnecting");
    } catch {
      // ignore
    }
    detachWs(c);
  }
  c.emit("closed", "client disconnected", "client_disconnected");
}

// Tears down the PC/DC and detaches the WS handlers WITHOUT ending the
// client - used between reconnect attempts. Does not clear userClosed.
export function teardownInternals(c: ClientCore): void {
  // The PC this timer was watching is about to go away; a stale fire would
  // read connectionState off a replaced (or null) pc.
  cancelDisconnectedGrace(c);
  // Glass can't answer a control request on a connection that is going.
  handoff.dropControlRequests(c);
  // Inputs and frame tags belong to the connection going away.
  c.inputLatency.reset();
  if (c.mouseBatchTimer !== null) {
    clearInterval(c.mouseBatchTimer);
    c.mouseBatchTimer = null;
  }
  c.mouseEventQueue = [];
  if (c.scrollTimer !== null) {
    c.clearTimeoutTracked(c.scrollTimer);
    c.scrollTimer = null;
  }
  c.scrollPending = null;
  if (c.statsTimer !== null) {
    clearInterval(c.statsTimer);
    c.statsTimer = null;
  }
  if (c.traceReportTimer !== null) {
    clearInterval(c.traceReportTimer);
    c.traceReportTimer = null;
  }
  stopRepairWait(c);
  c.lastStatsSample = null;
  c.lastJitterSample = null;
  c.lastTraceReportAt = null;
  // Bound to the PC's receiver we're tearing down; a fresh one is created
  // in pc.ontrack when the reconnect completes (see that handler above).
  if (c.encodedStreamChecker) {
    c.encodedStreamChecker.stop();
    c.encodedStreamChecker = null;
  }
  // The streams hold the peer connection's tracks, going with it; the
  // reconnect's lines bring fresh ones. The lines' mappings and the offers in
  // flight are the old connection's too.
  for (const st of c.sources.values()) st.stream = null;
  publish.detachAll(c);
  c.mids = new Map();
  c.pendingTracks = new Map();
  c.negotiation = Promise.resolve();
  c.awaitingAnswer = false;
  c.offerAgain = false;

  if (c.dataChannel) {
    try {
      if (
        c.dataChannel.readyState === "open" ||
        c.dataChannel.readyState === "connecting"
      ) {
        c.dataChannel.close();
      }
    } catch {
      // ignore
    }
    c.dataChannel.onmessage = null;
    c.dataChannel = null;
  }
  if (c.fastDataChannel) {
    try {
      if (
        c.fastDataChannel.readyState === "open" ||
        c.fastDataChannel.readyState === "connecting"
      ) {
        c.fastDataChannel.close();
      }
    } catch {
      // ignore
    }
    // No onmessage to null - this channel is send-only from this side
    // (see the field's own doc comment), never had one wired.
    c.fastDataChannel = null;
  }
  if (c.pc) {
    try {
      if (c.pc.connectionState !== "closed") c.pc.close();
    } catch {
      // ignore
    }
    c.pc.ontrack = null;
    c.pc.ondatachannel = null;
    c.pc.onicecandidate = null;
    c.pc.onconnectionstatechange = null;
    c.pc = null;
  }
  c.micSender = null;
  mic.stopMicTrack(c);
  // Detach the WS handlers so a reconnect's fresh socket owns the callbacks,
  // but only close it here if we're not doing a full teardown in disconnect
  // (which closes it explicitly). Between attempts, establish() opens a new
  // socket, so close the old one now.
  if (c.ws && !c.userClosed) {
    const old = c.ws;
    detachWs(c);
    try {
      old.close();
    } catch {
      // ignore
    }
  }
  c.peerConnected = false;
}

export function detachWs(c: ClientCore): void {
  if (!c.ws) return;
  c.ws.onopen = null;
  c.ws.onmessage = null;
  c.ws.onerror = null;
  c.ws.onclose = null;
  c.ws = null;
}
