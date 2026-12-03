import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlassClient } from "./index";
import { connectedClient, FakePeerConnection, FakeWebSocket, flush, hello, installFakes, TEST_URL } from "./testing/fakes";

// The member's microphone line on a session with a hosted browser: made on
// the join without waiting for the sound device (no AudioContext), and the
// microphone put on it when a person grants it.

let contexts = 0;

function countAudioContexts(): void {
  contexts = 0;
  class CountedAudioContext {
    constructor() {
      contexts++;
    }
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [{ kind: "audio" }] } };
    }
    createOscillator() {
      return { connect: (n: unknown) => n, start() {} };
    }
    createGain() {
      return { gain: { value: 1 }, connect: (n: unknown) => n };
    }
    async close() {}
  }
  vi.stubGlobal("AudioContext", CountedAudioContext);
}

const micLines = (pc: FakePeerConnection) => pc.transceivers.filter((t) => t.kind === "audio" && t.direction === "sendonly");

describe("the microphone line", () => {
  beforeEach(() => {
    installFakes();
    countAudioContexts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is made on the join with no AudioContext, and announced before the offer", async () => {
    const { client, ws, pc } = await connectedClient();
    expect(contexts).toBe(0);
    const lines = micLines(pc);
    expect(lines).toHaveLength(1);
    const publish = ws.sent.findIndex((m) => m.type === "publish");
    const offer = ws.sent.findIndex((m) => m.type === "offer");
    expect(ws.sent[publish]).toEqual({ type: "publish", mid: lines[0]!.mid, kind: "microphone" });
    expect(publish).toBeLessThan(offer);
    client.disconnect();
  });

  it("is made again, with no AudioContext, on a reconnect's new connection", async () => {
    const { client, ws: old } = await connectedClient();
    void client.reconnect().catch(() => {});
    await flush();
    old.closeNow(); // a new connection waits for the old socket to close
    await flush();
    const ws = FakeWebSocket.last();
    expect(ws).not.toBe(old);
    ws.open();
    ws.receive(hello());
    await flush();
    expect(contexts).toBe(0);
    expect(micLines(FakePeerConnection.last())).toHaveLength(1);
    client.disconnect();
  });

  it("is not made on a session with no hosted browser", async () => {
    const { client, pc } = await connectedClient({}, hello({ sources: [] }), []);
    expect(micLines(pc)).toHaveLength(0);
    expect(contexts).toBe(0);
    client.disconnect();
  });

  it("takes the microphone when it is granted, with no new offer", async () => {
    const track = { kind: "audio", readyState: "live", stop: vi.fn() };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [track] })) } });
    const { client, ws, pc } = await connectedClient();
    const offers = pc.offers;
    await client.grantMicAccess();
    await flush();
    expect(micLines(pc)[0]!.sender.replaceTrack).toHaveBeenCalledWith(track);
    expect(ws.sentOfType("mic_granted")).toHaveLength(1);
    expect(pc.offers).toBe(offers);
    client.disconnect();
  });
});

describe("an offer the browser can't make", () => {
  beforeEach(() => {
    installFakes();
    countAudioContexts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const step of ["createOffer", "setLocalDescription"] as const) {
    it(`ends a first connection at once when ${step} fails`, async () => {
      vi.spyOn(FakePeerConnection.prototype, step).mockRejectedValue(new Error(`${step} said no`));
      const client = new GlassClient({ link: TEST_URL, reconnect: false });
      const closed = vi.fn();
      client.on("closed", closed);
      const t0 = Date.now();
      const done = client.connect().then(() => "connected", (e: Error) => e.message);
      const ws = FakeWebSocket.last();
      ws.open();
      ws.receive(hello());
      const said = await Promise.race([done, new Promise((r) => setTimeout(() => r("still waiting"), 1000))]);
      expect(said).toContain(`${step} said no`);
      expect(Date.now() - t0).toBeLessThan(100);
      expect(closed).toHaveBeenCalledWith(expect.stringContaining(`${step} said no`), "connect_failed");
    });
  }

  it("says negotiation_failed once on a live connection, keeps it, and refuses what waited", async () => {
    const { client, pc } = await connectedClient();
    const errors: Array<[string, string | undefined]> = [];
    client.on("error", (message, code) => errors.push([message, code]));
    vi.spyOn(pc, "createOffer").mockRejectedValue(new Error("no offer"));
    const pub = client.publish({ kind: "video", id: "cam", getSettings: () => ({ width: 1280, height: 720 }) } as unknown as MediaStreamTrack, { kind: "camera" });
    const refused = vi.fn();
    pub.on("refused", refused);
    await flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(errors.filter(([, code]) => code === "negotiation_failed")).toHaveLength(1);
    expect(errors[0]![0]).toContain("no offer");
    expect(refused).toHaveBeenCalledWith("negotiation_failed");
    expect(pc.closed).toBe(false);
    // A later publication on the same connection is refused too, with no more offers.
    const offers = pc.offers;
    const later = client.publish({ kind: "audio", id: "mic", getSettings: () => ({}) } as unknown as MediaStreamTrack, { kind: "microphone" });
    const refusedLater = vi.fn();
    later.on("refused", refusedLater);
    await flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(refusedLater).toHaveBeenCalledWith("negotiation_failed");
    expect(errors.filter(([, code]) => code === "negotiation_failed")).toHaveLength(1);
    expect(pc.offers).toBe(offers);
    client.disconnect();
  });
});
