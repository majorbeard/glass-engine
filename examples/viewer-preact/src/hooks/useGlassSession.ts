import { useEffect, useRef, useState } from "preact/hooks";
import {
  createGlassClient,
  createGlassSession,
  deleteGlassSession,
  redeemGlassTicket,
  requestGateTicket,
  GlassGateError,
  type GlassClient,
  type GlassDialog,
  type GlassPlaybackState,
  type GlassSourceInfo,
} from "@glass/client";
import {
  API_TOKEN,
  CAN_CREATE_SESSIONS,
  AUDIO_INPUT,
  CODEC,
  CONTENT_HINT,
  INPUT_MODE,
  DECODE_READBACK_ENABLED,
  ENCODED_STREAM_CHECK_ENABLED,
  GLASS_ADDR,
  engineOf,
  gateFromLink,
  ICE_TRANSPORT_POLICY,
  JITTER_BUFFER_TARGET_MS,
  PIXEL_TRACE_ENABLED,
  TRACE_REPORT_INTERVAL_MS,
} from "../config";

export type Notify = (toast: { message: string; type: "success" | "error" | "info" }) => void;

// One other member of the session, as the owner's panel shows it: whether
// it holds the viewed source's input track, and whether it is an owner.
export interface Member {
  connectionId: string;
  producesInput: boolean;
  isOwner: boolean;
}

// The session this tab joins: its id and the link it connects with.
interface Joined {
  id: string;
  link: string;
}

// sessionIdOf is a link's session id, .../v1/sessions/{id}/connect?token=...
function sessionIdOf(link: string): string {
  return new URL(link).pathname.match(/\/v1\/sessions\/([^/]+)\//)?.[1] ?? "";
}

// shownSource is the source this viewer shows: the session's hosted browser
// or playback, else the first that has a picture. The application's choice:
// a viewer renders one source.
function shownSource(sources: GlassSourceInfo[]): string | null {
  const s = sources.find((x) => x.kind === "browser" || x.kind === "playback") ?? sources.find((x) => x.capabilities.video !== false);
  return s?.id ?? null;
}

// sessionFromGate asks glass gate for a ticket and redeems it with the engine
// the gate names. A passphrase gate refuses a request without its phrase, so
// the visitor is asked for it, again if it was wrong.
async function sessionFromGate(gate: string, code: string | null): Promise<Joined> {
  let passphrase: string | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      const t = await requestGateTicket({ gate, code: code ?? undefined, passphrase });
      const session = await redeemGlassTicket({ ticket: t.ticket, baseUrl: t.engine });
      return { id: session.id, link: session.link.url };
    } catch (err) {
      const refused = err instanceof GlassGateError && err.code === "gate_refused";
      if (!refused || code || attempt >= 5) throw err;
      const asked = window.prompt(attempt === 0 ? "This session needs a passphrase:" : "That passphrase is not right. Try again:");
      if (asked === null) throw new Error("A passphrase is needed to start a session.");
      passphrase = asked;
    }
  }
}

// gateMessage is what the visitor reads when the gate gives no session.
function gateMessage(err: unknown): string {
  if (err instanceof GlassGateError) {
    if (err.code === "rate_limited") {
      return `Many sessions are starting right now. Try again${err.retryAfterSeconds ? ` in ${err.retryAfterSeconds} s` : " shortly"}.`;
    }
    if (err.code === "gate_refused") {
      return `This link can't be used: ${err.message}. Ask whoever shared it for a new one.`;
    }
    return `No session could be started: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

// The tab's own session, kept across a reload. Glass holds a session for its
// reconnect grace after the page using it unloads, and connecting with the
// same link within that time resumes it with its page as it was (see
// GlassClient's comment on a session's lifetime in @glass/client).
// sessionStorage is per tab, so another tab never picks it up.
const KEPT_SESSION_KEY = "glass-viewer-session";

function keptSession(): Joined | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEPT_SESSION_KEY) ?? "null");
    return kept && typeof kept.id === "string" && typeof kept.link === "string" ? { id: kept.id, link: kept.link } : null;
  } catch {
    return null;
  }
}

function keepSession(session: Joined | null): void {
  try {
    if (session) {
      sessionStorage.setItem(KEPT_SESSION_KEY, JSON.stringify({ id: session.id, link: session.link }));
    } else {
      sessionStorage.removeItem(KEPT_SESSION_KEY);
    }
  } catch {
    // No storage (a private window, say): a reload starts a new session.
  }
}

// useGlassSession creates a session (or, after a reload, rejoins the tab's
// own; see keptSession), builds the client, connects it, and reflects the
// client's events as state. A fresh session is created (and sessionEpoch
// bumped) when the server closes the old one outright; see the "closed"
// handler below.
export function useGlassSession(notify: Notify) {
  const [isActive, setIsActive] = useState(false);
  const [client, setClient] = useState<GlassClient | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hijackedUrl, setHijackedUrl] = useState<string | null>(null);
  // Pending, not-yet-claimed downloads (see client.on("downloadReady")
  // below) - a list, not a single value, since the remote page can trigger
  // several in quick succession and each needs its own explicit-click
  // prompt (prompt-then-save, not auto-save - unlike toastMessage, this must NOT
  // auto-dismiss, or an operator who glances away for 3s could miss the
  // only chance to save a file the backend will delete after 10 minutes).
  const [pendingDownloads, setPendingDownloads] = useState<
    { filename: string; guid: string; url: string }[]
  >([]);
  // Upload direction's counterpart:
  // null = no active prompt, otherwise whether the remote page's file input
  // accepts multiple files - controls the hidden <input type="file">'s own
  // `multiple` attribute below. Unlike pendingDownloads there's only ever
  // one of these at a time (a real browser can only show one native file
  // picker at once - see uploadManager's own doc comment), and
  // "uploading"/"uploadError" track the one in-flight request's own state
  // for the prompt UI to reflect.
  const [fileChooserMultiple, setFileChooserMultiple] = useState<boolean | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Mic access prompt - the
  // remote page's own getUserMedia({audio:true}) call is genuinely
  // blocked server-side until this operator answers via
  // client.grantMicAccess()/denyMicAccess(). null = no request pending;
  // the origin string doubles as both "a request is pending" and "which
  // site is asking" for the prompt text below. micError surfaces a real
  // device/permission failure from grantMicAccess() itself (no mic
  // present, the browser's own native prompt denied) - grantMicAccess()
  // already falls back to denying the remote page automatically in that
  // case, this is purely so the operator sees why.
  const [micAccessOrigin, setMicAccessOrigin] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [micGranting, setMicGranting] = useState(false);
  const [currentURL, setCurrentURL] = useState("");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  // Input handoff (docs/protocol.md's "Control handoff" section) - see the
  // client.on("capabilitiesChanged"/"inputRequested") wiring below.
  // sessionId is stashed separately from the `session` local the connect
  // effect otherwise keeps to itself, purely so handleShareWatchOnlyLink
  // (triggered by a later user click, well after that effect has run) can
  // still mint a grant for the right session.
  const [sessionId, setSessionId] = useState<string | null>(null);
  // The token of the link this viewer joined with: the stats stream takes
  // it, since a browser can't send a header there.
  const [linkToken, setLinkToken] = useState<string | null>(null);
  // Whether this is a browser session (its link is under /v1/sessions/): only
  // a browser session has the statistics stream this viewer reads.
  const [browserSession, setBrowserSession] = useState(false);
  // The engine this session lives on, from its link: the build's address, or
  // the one a gate named.
  const [engine, setEngine] = useState<string | null>(null);
  const [producesInput, setProducesInput] = useState(false);
  // The source this viewer shows and sends input to (shownSource).
  const [sourceId, setSourceId] = useState<string | null>(null);
  // Several viewers may hold control at once; in the session's default input
  // mode only one of them drives the page at a time. True while that is
  // someone else (the "floorChanged" event).
  const [otherHasFloor, setOtherHasFloor] = useState(false);
  // The page's open JavaScript dialog, when the stream does not picture it
  // (the "dialog" event); null otherwise.
  const [pageDialog, setPageDialog] = useState<GlassDialog | null>(null);
  // Owner-controlled handoff (docs/protocol.md's "Owner-controlled
  // handoff" section) - see client.on("rosterChanged") wiring below.
  const [isOwner, setIsOwner] = useState(false);
  const [connections, setConnections] = useState<Member[]>([]);
  // The shown source is stalled: its publisher dropped or went silent. The
  // frozen last frame stays up.
  const [sourceStalled, setSourceStalled] = useState(false);
  // The codec of each source whose picture this browser can't play, by
  // source: the engine may say so before it announces the source.
  const [unplayable, setUnplayable] = useState<Record<string, string>>({});
  // This connection's quality as Glass reports it: "poor" and "lost" are shown.
  const [linkQuality, setLinkQuality] = useState<"excellent" | "good" | "poor" | "lost" | null>(null);
  // Whether the session is being recorded (the "recording" event): the
  // engine tells every viewer, and this viewer shows it.
  const [recording, setRecording] = useState(false);
  // A playback session's state (the "playback" event); null otherwise.
  const [playback, setPlayback] = useState<GlassPlaybackState | null>(null);
  // Bumped to force the session-lifecycle effect below to re-run and create
  // a brand new session - the SDK's own reconnectLoop already handles a
  // recoverable drop (same session ID, held for reconnect server-side), but
  // has no path for a session the server closed outright (e.g. Glass's own
  // zombie-detection killing a hung Chrome process): the client just
  // had nothing left to talk to and sat there. autoRetryCountRef bounds how
  // many times this fires in a row before giving up and asking the user to
  // reload - a backend that's genuinely down shouldn't retry forever.
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const autoRetryCountRef = useRef(0);
  const maxAutoRetries = 3;

  // --- Client lifecycle: create a session, build the client, connect. The SDK
  // owns reconnection/backoff internally - the app just reflects its events. ---
  useEffect(() => {
    let cancelled = false;
    let c: GlassClient | null = null;
    // The session this tab made, ended when the tab is done with it.
    let ownSession: string | null = null;
    // The shown source, and what its holders say (inputHolders).
    let shown: string | null = null;
    let holders: string[] = [];
    // refresh rebuilds what the owner's panel and the header show from the
    // client: the members, and who holds the shown source.
    const refresh = () => {
      if (!c || cancelled) return;
      const me = c.connectionId();
      setProducesInput(me !== null && holders.includes(me));
      setConnections(c.members().map((m) => ({ connectionId: m.connectionId, producesInput: holders.includes(m.connectionId), isOwner: m.owner })));
    };
    // attachLink: test-only escape hatch, not a
    // real product feature. Backend-simulated interaction tooling
    // creates a session via the API
    // directly so it can drive it via POST /v1/sessions/{id}/input, and
    // needs a way for a human to actually watch that exact session rather
    // than the viewer silently creating its own separate one - a runtime
    // query param, not a build-time env var, since the session ID/URL
    // differ on every validation run. Absent in every normal use of this
    // viewer, which keeps creating its own session exactly as before.
    const attachLink = new URLSearchParams(window.location.search).get("attachLink");
    // ?ticket=: a session ticket your backend signed, redeemed once for a new
    // session this tab then owns. It holds no API token, so it can neither
    // delete the session nor create another when this one ends.
    const ticket = new URLSearchParams(window.location.search).get("ticket");
    // #gate=...&code=..., or VITE_GLASS_GATE: glass gate gives a ticket. A link's
    // code is used once a session; an open gate may give a fresh one on a retry.
    const { gate, code: gateCode } = gateFromLink();

    (async () => {
      // createGlassSession and the client reject a protocol major they don't
      // speak, so nothing here needs to check the version itself.

      // A non-zero sessionEpoch means this run was triggered by an
      // auto-retry after the previous session was closed out from under us
      // (see the "closed" handler below) - the old session's
      // URL/navigation/active state is meaningless for the fresh one about
      // to be created.
      if (sessionEpoch > 0) {
        setIsActive(false);
        setCurrentURL("");
        setCanGoBack(false);
        setCanGoForward(false);
      }

      // A reload of this tab rejoins the session it had, unless this run is
      // the retry after that session was closed.
      const kept = !attachLink && sessionEpoch === 0 ? keptSession() : null;
      let session: Joined;
      if (attachLink) {
        session = { id: sessionIdOf(attachLink), link: attachLink };
      } else if (kept) {
        session = kept;
      } else if (ticket && sessionEpoch === 0) {
        try {
          const redeemed = await redeemGlassTicket({ ticket, baseUrl: GLASS_ADDR });
          session = { id: redeemed.id, link: redeemed.link.url };
        } catch (err: any) {
          if (!cancelled) setError(`This link could not be opened: ${err.message}`);
          return;
        }
        // A ticket works once; a reload rejoins the kept session instead.
        const url = new URL(window.location.href);
        url.searchParams.delete("ticket");
        window.history.replaceState(null, "", url);
      } else if (gate && (sessionEpoch === 0 || !gateCode)) {
        try {
          session = await sessionFromGate(gate, gateCode);
        } catch (err) {
          if (!cancelled) setError(gateMessage(err));
          return;
        }
        // A link's code has been used; a reload rejoins the kept session instead.
        if (gateCode) {
          const url = new URL(window.location.href);
          url.hash = "";
          window.history.replaceState(null, "", url);
        }
      } else if (!CAN_CREATE_SESSIONS) {
        if (!cancelled) setError("This viewer opens session links. Ask whoever runs the engine for a link.");
        return;
      } else {
        try {
          const created = await createGlassSession({
            baseUrl: GLASS_ADDR,
            apiToken: API_TOKEN,
            sources: [{ kind: "browser", audioInput: AUDIO_INPUT, contentHint: CONTENT_HINT, codec: CODEC, inputMode: INPUT_MODE }],
          });
          session = { id: created.id, link: created.link.url };
        } catch (err: any) {
          if (!cancelled) setError(`Failed to create session: ${err.message}`);
          return;
        }
      }
      // Only a session this run created is deleted here: a kept one may be
      // what the next run rejoins.
      if (cancelled) {
        if (!attachLink && !kept && !ticket && !gate) {
          void deleteGlassSession({ id: session.id, baseUrl: GLASS_ADDR, apiToken: API_TOKEN }).catch(() => {});
        }
        return;
      }
      setSessionId(session.id);
      setLinkToken(new URL(session.link).searchParams.get("token"));
      setEngine(engineOf(session.link));
      if (!attachLink) keepSession(session);
      // The tab made this session itself with the API token: it ends it when
      // done. An attached viewer, a ticket's or a gate's never does: it does
      // not own the session and must not end it for anyone else.
      ownSession = !attachLink && !ticket && !gate ? session.id : null;

      c = createGlassClient({
        link: session.link,
        ...(ICE_TRANSPORT_POLICY
          ? { iceTransportPolicy: ICE_TRANSPORT_POLICY }
          : {}),
        // @internal trace diagnostics - see TRACE_REPORT_INTERVAL_MS/
        // PIXEL_TRACE_ENABLED's own doc comment above. Cast needed since
        // these fields are deliberately not part of the exported
        // GlassClientOptions type.
        ...(TRACE_REPORT_INTERVAL_MS
          ? { __internalTraceReportIntervalMs: TRACE_REPORT_INTERVAL_MS }
          : {}),
        ...(PIXEL_TRACE_ENABLED ? { __internalPixelTraceEnabled: true } : {}),
        ...(ENCODED_STREAM_CHECK_ENABLED
          ? { __internalEncodedStreamCheckEnabled: true }
          : {}),
        ...(DECODE_READBACK_ENABLED
          ? { __internalDecodeReadbackEnabled: true }
          : {}),
        ...(JITTER_BUFFER_TARGET_MS
          ? { __internalJitterBufferTargetMs: JITTER_BUFFER_TARGET_MS }
          : {}),
      } as Parameters<typeof createGlassClient>[0]);

      c.on("connected", () => {
        if (cancelled) return;
        autoRetryCountRef.current = 0;
        // A new connection's quality is reported again once known: the last one's isn't kept.
        setLinkQuality(null);
        setIsConnected(true);
        setError(null);
        // Attached sessions (watchers of a shared browser session, relay
        // viewers) never navigate themselves - a shared browser's controller
        // is some other tab, and a relay stream has no
        // navigation concept at all - so waiting for a "navigation" event
        // to leave the URL-bar landing screen (see the effect below) would
        // hang forever even though the connection and video are live.
        // Attach mode always means "something else owns this session's
        // content"; activate immediately on connect instead. Except a browser
        // that has not opened a page yet: it has nothing to show, so it
        // waits on the start screen until its first navigation (below).
        const shownKind = c!.sources().find((x) => x.id === shown)?.kind;
        if (attachLink && shownKind !== "browser") setIsActive(true);
        refresh();
      });
      // hello says who this connection is and what the session holds.
      c.on("hello", (_id, owner) => {
        if (cancelled) return;
        setIsOwner(owner);
        // Said again on each connection.
        setUnplayable({});
        shown = shownSource(c!.sources());
        setSourceId(shown);
        setBrowserSession(c!.sources().some((x) => x.id === shown && x.kind === "browser"));
        refresh();
      });
      c.on("sourceAdded", (src) => {
        if (cancelled || shown) return;
        shown = shownSource(c!.sources());
        setSourceId(shown);
        setBrowserSession(src.id === shown && src.kind === "browser");
      });
      const canPlay = (id: string) => setUnplayable(({ [id]: _, ...rest }) => rest);
      c.on("codecUnsupported", (id, codec) => {
        if (!cancelled) setUnplayable((u) => ({ ...u, [id]: codec }));
      });
      c.on("sourceRemoved", (id) => {
        if (!cancelled) canPlay(id);
      });
      c.on("track", (id, stream) => {
        if (!cancelled && stream.getVideoTracks().length > 0) canPlay(id);
      });
      c.on("sourceUpdated", (src) => {
        if (!cancelled && src.id === shown) setSourceStalled(src.state === "stalled");
      });
      c.on("inputHolders", (id, now, floor) => {
        if (cancelled || id !== shown) return;
        const me = c!.connectionId();
        const had = me !== null && holders.includes(me);
        holders = now;
        const has = me !== null && now.includes(me);
        setOtherHasFloor(floor !== null && floor !== me);
        refresh();
        if (had !== has) notify({ message: has ? "You now have control" : "You released control", type: "info" });
      });
      c.on("dialog", (d, id) => {
        if (!cancelled && id === shown) setPageDialog(d.open && !d.inPicture ? d : null);
      });
      // The engine says only whether it records, not why it stopped (the
      // API, a limit, low disk): say that it stopped, so the mark does not
      // just vanish. On a reconnect the first message may be the stop.
      let wasRecording = false;
      c.on("recording", (active) => {
        if (cancelled) return;
        if (wasRecording && !active) notify({ message: "Recording stopped", type: "info" });
        wasRecording = active;
        setRecording(active);
      });
      c.on("playback", (state, id) => {
        if (!cancelled && id === shown) setPlayback(state);
      });
      c.on("disconnected", () => {
        if (!cancelled) setIsConnected(false);
      });
      // The owner's panel: the members, as they come and go.
      c.on("membersChanged", () => refresh());
      c.on("connectionQuality", (quality) => {
        if (!cancelled) setLinkQuality(quality);
      });
      c.on("inputRequested", () => {
        if (cancelled) return;
        notify({
          message: "Another viewer is requesting control",
          type: "info",
        });
      });
      // Tell the user why nothing happened. Only for deliberate actions (a
      // click, key or tap): pointer moves and scrolling over a view-only
      // stream aren't worth a notice. Reports are already coalesced.
      c.on("inputDropped", (drop) => {
        if (cancelled) return;
        if (drop.code === "owner_only") {
          notify({ message: "Only the session owner can navigate", type: "info" });
        } else if (
          drop.code === "floor_taken" &&
          ["mousedown", "keydown", "touchstart"].includes(drop.eventType)
        ) {
          notify({ message: "Another viewer is in control right now", type: "info" });
        } else if (
          drop.code === "not_authorized" &&
          ["mousedown", "keydown", "touchstart"].includes(drop.eventType)
        ) {
          notify({ message: "View only: you don't have control of this session", type: "info" });
        } else if (drop.code === "invalid" && drop.eventType === "paste_text") {
          // The engine takes a paste of up to 60 KiB.
          notify({ message: "That paste is too long to send (60 KB at most)", type: "info" });
        }
      });
      // A refusal for now (the engine's viewer limit) comes just before the retry it causes, so the
      // retry message can say why instead of retrying without a reason.
      let refusedReason: string | null = null;
      c.on("refused", (reason) => {
        refusedReason = reason;
        if (!cancelled) setError(reason);
      });
      c.on("reconnecting", (attempt, max) => {
        if (cancelled) return;
        const why = refusedReason ? `${refusedReason}. ` : "";
        refusedReason = null;
        setError(`${why}Reconnecting… (attempt ${attempt}/${max})`);
      });
      c.on("newTabRequested", (url) => {
        if (!cancelled) setHijackedUrl(url);
      });
      c.on("navigation", (nav, id) => {
        if (cancelled || id !== shown) return;
        setCurrentURL(nav.url || "");
        setCanGoBack(nav.canGoBack || false);
        setCanGoForward(nav.canGoForward || false);
        setIsLoading(nav.loading || false);
        // A real navigation update means the session has real content to
        // show, regardless of whether THIS tab was the one that triggered
        // it: an attached viewer's whole
        // point is watching a session navigated by something else (e.g.
        // server-side test tooling's own
        // navigation), but isActive was previously only ever flipped by
        // handleNavigate's own local click, leaving an attached viewer
        // stuck on the landing screen forever even though connected and
        // receiving real state. A no-op for normal same-tab navigation,
        // which already sets isActive itself before this event ever fires.
        // A new browser's blank tab is not content yet.
        if (nav.url && nav.url !== "about:blank") setIsActive(true);
      });
      c.on("clipboardText", (text) => {
        if (cancelled) return;
        if (!text) {
          notify({ message: "Nothing selected to copy", type: "info" });
          return;
        }
        navigator.clipboard.writeText(text).then(
          () => notify({ message: "Copied to clipboard", type: "success" }),
          (e) => {
            console.error("Clipboard write failed", e);
            notify({ message: "Copy failed", type: "error" });
          }
        );
      });
      c.on("error", (message) => {
        if (!cancelled) setError(message);
      });
      // Dev console: forward the remote page's own console.*() calls into
      // this tab's real DevTools console, tagged so they're distinguishable
      // from this app's own logging - the simplest possible integration of
      // the "dev console" feature, matching level to the real console
      // method where one exists (console[level] falls back to console.log
      // for anything unrecognized, e.g. Chrome's "startGroup"/"table").
      c.on("consoleMessage", (level, text) => {
        if (cancelled) return;
        const fn = (console as unknown as Record<string, (...args: unknown[]) => void>)[level] ?? console.log;
        fn(`[remote console:${level}]`, text);
      });
      // File download prompt -
      // surfaces a persistent, explicit-click prompt rather than fetching
      // c.downloadUrl(guid) automatically. See pendingDownloads' own doc
      // comment for why this doesn't reuse the auto-dismissing Toast.
      c.on("downloadReady", (filename, guid, id) => {
        if (cancelled) return;
        setPendingDownloads((prev) => [...prev, { filename, guid, url: c!.source(id).downloadUrl(guid) }]);
      });
      // File upload prompt - the
      // other direction's counterpart to downloadReady above. Opens no
      // native dialog itself; it just arms the hidden file input rendered
      // below, which is what actually raises the operator's OS file picker
      // once they click the visible prompt button.
      c.on("fileChooserOpened", (multiple) => {
        if (cancelled) return;
        setUploadError(null);
        setFileChooserMultiple(multiple);
      });
      c.on("fileChooserClosed", () => {
        if (cancelled) return;
        setFileChooserMultiple(null);
        setUploading(false);
      });
      // Mic access prompt - see
      // micAccessOrigin's own doc comment. A fresh request always replaces
      // any stale prompt state from a previous one.
      c.on("micAccessRequested", (origin) => {
        if (cancelled) return;
        setMicError(null);
        setMicGranting(false);
        setMicAccessOrigin(origin);
      });
      c.on("closed", (_reason, code) => {
        if (cancelled) return;
        setIsConnected(false);
        // A user-initiated disconnect closes silently; a lost/exhausted
        // connection surfaces an actionable message.
        if (code === "client_disconnected") return;
        // A new session would not help: the link itself no longer admits anyone.
        if (code === "link_expired") {
          setError("This link has expired. Ask whoever shared it for a new one.");
          return;
        }
        if (code === "link_revoked") {
          setError("This link has been revoked. Ask whoever shared it for a new one.");
          return;
        }
        // Retrying can't help: this viewer and the engine speak different protocol versions.
        if (code === "protocol_mismatch") {
          setError("This viewer doesn't match the engine's version. Ask whoever runs it to update the viewer.");
          return;
        }
        // attachLink viewers don't own the session (see its own doc
        // comment above) - if it's gone, that's the owner's session to
        // recreate, not this watch-only tab's.
        if (attachLink || ticket || gateCode) {
          if (ticket || gateCode) keepSession(null);
          // The engine said the session is gone: it ended, so a reload would not bring it back.
          if (code === "session_not_found") {
            setError("This session has ended.");
            return;
          }
          setError("Connection lost and could not be restored. Please reload.");
          return;
        }
        // The session is gone or out of reach: a reload must not try it again.
        keepSession(null);
        if (autoRetryCountRef.current >= maxAutoRetries) {
          setError("Connection lost and could not be restored. Please reload.");
          return;
        }
        autoRetryCountRef.current += 1;
        setError(kept ? "Your previous session has ended - starting a new one…" : "Connection lost - starting a new session…");
        setSessionEpoch((e) => e + 1);
      });

      setClient(c);
      try {
        await c.connect();
      } catch (connectErr: any) {
        // The "closed" handler above already surfaced the failure.
      }
    })();

    return () => {
      cancelled = true;
      // The tab is done with its own session: it ends it, so it is no longer
      // kept. A page unload never reaches here: the session is held for a
      // reload.
      if (c) {
        c.disconnect();
        if (ownSession) void deleteGlassSession({ id: ownSession, baseUrl: GLASS_ADDR, apiToken: API_TOKEN }).catch(() => {});
        if (!attachLink) keepSession(null);
      }
      setClient(null);
      setIsConnected(false);
    };
  }, [sessionEpoch]);

  return {
    isActive,
    setIsActive,
    client,
    isConnected,
    isLoading,
    setIsLoading,
    error,
    setError,
    hijackedUrl,
    setHijackedUrl,
    pendingDownloads,
    setPendingDownloads,
    fileChooserMultiple,
    setFileChooserMultiple,
    uploading,
    setUploading,
    uploadError,
    setUploadError,
    micAccessOrigin,
    setMicAccessOrigin,
    micError,
    setMicError,
    micGranting,
    setMicGranting,
    currentURL,
    canGoBack,
    canGoForward,
    sessionId,
    sourceId,
    linkToken,
    browserSession,
    engine,
    producesInput,
    otherHasFloor,
    pageDialog,
    isOwner,
    connections,
    sourceStalled,
    unplayableCodec: (sourceId && unplayable[sourceId]) || null,
    linkQuality,
    recording,
    playback,
    sessionEpoch,
  };
}
