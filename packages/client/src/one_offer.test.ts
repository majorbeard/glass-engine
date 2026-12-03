import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlassClient } from "./index";
import { connectedClient, FakePeerConnection, FakeWebSocket, flush, hello, installFakes, TEST_URL } from "./testing/fakes";

// One offer at a time: an offer asked for while the last waits for its answer
// is made once that answer is in, so no answer meets a newer offer.

const track = (kind: "video" | "audio", id: string) =>
  ({ kind, id, getSettings: () => (kind === "video" ? { width: 1280, height: 720 } : {}) }) as unknown as MediaStreamTrack;

describe("one offer at a time", () => {
  beforeEach(() => {
    installFakes();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("holds a second offer until the first is answered, then makes one", async () => {
    const { client, ws, pc } = await connectedClient();
    const before = ws.sentOfType("offer").length;
    client.publish(track("video", "cam"), { kind: "camera" });
    await flush();
    expect(ws.sentOfType("offer")).toHaveLength(before + 1);
    // Two more asked for while it waits.
    ws.receive({ type: "slots_needed", video: 1, audio: 0 });
    client.publish(track("video", "cam2"), { kind: "camera" });
    await flush();
    expect(ws.sentOfType("offer")).toHaveLength(before + 1);
    ws.receive({ type: "answer", sdp: "answer-2" });
    await flush();
    expect(ws.sentOfType("offer")).toHaveLength(before + 2);
    // Nothing more is owed.
    ws.receive({ type: "answer", sdp: "answer-3" });
    await flush();
    expect(ws.sentOfType("offer")).toHaveLength(before + 2);
    expect(pc.closed).toBe(false);
    client.disconnect();
  });

  it("makes the held offer after a refused answer too", async () => {
    const { client, ws, pc } = await connectedClient();
    const errors: Array<string | undefined> = [];
    client.on("error", (_m, code) => errors.push(code));
    const before = ws.sentOfType("offer").length;
    client.publish(track("video", "cam"), { kind: "camera" });
    await flush();
    ws.receive({ type: "slots_needed", video: 1, audio: 0 });
    await flush();
    vi.spyOn(pc, "setRemoteDescription").mockRejectedValueOnce(new Error("no"));
    ws.receive({ type: "answer", sdp: "answer-2" });
    await flush();
    expect(errors).toContain("answer_refused");
    expect(ws.sentOfType("offer")).toHaveLength(before + 2);
    client.disconnect();
  });

  it("is not left waiting when Glass can't answer, and refuses what waited", async () => {
    const { client, ws } = await connectedClient();
    const before = ws.sentOfType("offer").length;
    client.publish(track("video", "cam"), { kind: "camera" });
    await flush();
    const later = client.publish(track("video", "cam2"), { kind: "camera" });
    const refused = vi.fn();
    later.on("refused", refused);
    await flush();
    ws.receive({ type: "error", code: "negotiation_failed", error: "can't" });
    await flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(refused).toHaveBeenCalledWith("negotiation_failed");
    expect(ws.sentOfType("offer")).toHaveLength(before + 1);
    client.disconnect();
  });

  it("starts a new connection with no offer held", async () => {
    const client = new GlassClient({ link: TEST_URL, reconnect: false });
    const first = client.connect();
    const ws = FakeWebSocket.last();
    ws.open();
    ws.receive(hello());
    await flush();
    // The first offer is out and never answered; the connection is given up.
    void first.catch(() => {});
    client.disconnect();
    await flush();
    const again = client.connect();
    const ws2 = FakeWebSocket.last();
    expect(ws2).not.toBe(ws);
    ws2.open();
    ws2.receive(hello());
    await flush();
    expect(ws2.sentOfType("offer")).toHaveLength(1);
    expect(FakePeerConnection.last().offers).toBe(1);
    void again.catch(() => {});
    client.disconnect();
  });
});
