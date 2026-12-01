// client.reconnect(), through the public API, against the fakes playing the
// engine's side.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlassClient } from "./index";
import { connectedClient, FakePeerConnection, FakeWebSocket, flush, handshake, hello, installFakes, TEST_URL } from "./testing/fakes";

beforeEach(() => {
  installFakes();
  FakeWebSocket.holdCloses = true;
});
afterEach(() => {
  FakeWebSocket.holdCloses = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SRC = "s1";
const viewer = () => hello({ connectionId: "c1", sources: [{ id: SRC, kind: "camera", state: "live" }] });

function record(client: GlassClient): string[] {
  const events: string[] = [];
  client.on("disconnected", () => events.push("disconnected"));
  client.on("reconnecting", (n, max) => events.push(`reconnecting ${n}/${max}`));
  client.on("connected", () => events.push("connected"));
  client.on("closed", (_reason, code) => events.push(`closed ${code}`));
  client.on("track", (id) => events.push(`track ${id}`));
  return events;
}

// Plays the engine for the newest socket: hello, the answer, and a track.
async function connectAgain(): Promise<void> {
  const { pc } = await handshake(FakeWebSocket.last(), viewer(), []);
  FakeWebSocket.last().receive({ type: "tracks", tracks: [{ mid: "0", kind: "audio", source: SRC }] });
  pc.deliverTrack("0", { kind: "audio" });
  await flush();
}

describe("reconnect", () => {
  // With automatic reconnects off, and through the listeners it had.
  it.each([false, { maxAttempts: 4 }])("replaces the connection as a drop would (reconnect: %j)", async (reconnect) => {
    const { client, ws, pc } = await connectedClient({ reconnect }, viewer(), []);
    const events = record(client);
    const done = client.reconnect();
    await flush();
    // No code: not the 1000 of a deliberate leave, which gives the place up.
    expect(ws.closedWith).toEqual({ code: undefined, reason: undefined });
    expect(pc.connectionState).toBe("closed");
    // Nothing new until the old socket has closed.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(events).toEqual(["disconnected"]);
    ws.closeNow();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    await connectAgain();
    await done;
    expect(events).toEqual(["disconnected", expect.stringMatching(/^reconnecting 1\//), "connected", `track ${SRC}`]);
    expect(FakePeerConnection.last()).not.toBe(pc);
    expect(client.connectionId()).toBe("c1");
    expect(client.source(SRC).stream()).not.toBeNull();
    client.disconnect();
  });

  it("does not wait for ever on a socket that never closes", async () => {
    const { client } = await connectedClient({}, viewer(), []);
    vi.useFakeTimers();
    const done = client.reconnect();
    await vi.advanceTimersByTimeAsync(2999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.useRealTimers();
    await connectAgain();
    await done;
    client.disconnect();
  });

  it("publishes again what is still published, and not what was refused", async () => {
    const rights = { watch: "all", publish: ["microphone"], control: [], owner: false };
    const { client, ws } = await connectedClient({}, hello({ owner: false, rights, sources: [] }), []);
    const mic = (id: string) => ({ kind: "audio", id, getSettings: () => ({}) }) as unknown as MediaStreamTrack;
    const kept = client.publish(mic("kept"), { kind: "microphone" });
    await flush();
    const refused = client.publish(mic("refused"), { kind: "microphone" });
    await flush();
    ws.receive({ type: "publish_refused", mid: refused.mid(), reason: "negotiation_failed" });
    await flush();
    const done = client.reconnect();
    ws.closeNow();
    await flush();
    const next = FakeWebSocket.last();
    await handshake(next, hello({ owner: false, rights, sources: [] }), []);
    await done;
    expect(client.publications()).toEqual([kept]);
    expect(next.sentOfType("publish")).toEqual([{ type: "publish", mid: kept.mid(), kind: "microphone" }]);
    expect(FakePeerConnection.last().transceivers.filter((t) => t.direction === "sendonly")).toHaveLength(1);
    client.disconnect();
  });

  it("is one reconnect, called twice and by a listener", async () => {
    const { client, ws } = await connectedClient({}, viewer(), []);
    const events = record(client);
    let third: Promise<void> | undefined;
    client.on("disconnected", () => (third = client.reconnect()));
    const first = client.reconnect();
    const second = client.reconnect();
    ws.closeNow();
    await flush();
    const during = client.reconnect();
    await connectAgain();
    await Promise.all([first, second, third, during]);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(events.filter((e) => e === "disconnected")).toHaveLength(1);
    client.disconnect();
  });

  it("waits for an automatic reconnect, and for the first connect", async () => {
    const { client, ws } = await connectedClient({ reconnect: { maxAttempts: 2 } }, viewer(), []);
    ws.drop(1006);
    const during = client.reconnect();
    await connectAgain();
    await during;
    expect(FakeWebSocket.instances).toHaveLength(2);
    client.disconnect();

    const first = new GlassClient({ link: TEST_URL, reconnect: false });
    const connecting = first.connect();
    const waiting = first.reconnect();
    await connectAgain();
    await Promise.all([connecting, waiting]);
    expect(FakeWebSocket.instances).toHaveLength(3);
    first.disconnect();
  });

  it("rejects before connect(), and once the client has closed", async () => {
    await expect(new GlassClient({ link: TEST_URL }).reconnect()).rejects.toThrow("call connect() first");
    const { client } = await connectedClient({}, viewer(), []);
    client.disconnect();
    await expect(client.reconnect()).rejects.toThrow("has closed");
    expect(FakeWebSocket.instances).toHaveLength(1);

    const { client: lost, ws } = await connectedClient({ reconnect: false }, viewer(), []);
    ws.drop(1006);
    await expect(lost.reconnect()).rejects.toThrow("has closed");
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("rejects when the client is disconnected meanwhile, at each point", async () => {
    // While the old socket closes.
    const { client, ws } = await connectedClient({}, viewer(), []);
    const closing = client.reconnect();
    client.disconnect();
    await expect(closing).rejects.toThrow("closed before it reconnected");
    ws.closeNow();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);

    // By a "disconnected" listener.
    const { client: second } = await connectedClient({}, viewer(), []);
    second.on("disconnected", () => second.disconnect());
    await expect(second.reconnect()).rejects.toThrow();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // While it waits to try again.
    const { client: third, ws: ws3 } = await connectedClient({ reconnect: { maxAttempts: 3, delaysMs: [60000] } }, viewer(), []);
    const retrying = third.reconnect();
    ws3.closeNow();
    await flush();
    FakeWebSocket.last().drop(1006);
    await flush();
    third.disconnect();
    await expect(retrying).rejects.toThrow("closed before it reconnected");
  });

  it("rejects, with closed, when its attempts run out", async () => {
    const { client, ws } = await connectedClient({ reconnect: { maxAttempts: 1, delaysMs: [1] } }, viewer(), []);
    const events = record(client);
    const done = client.reconnect();
    ws.closeNow();
    await flush();
    FakeWebSocket.last().drop(1006);
    await expect(done).rejects.toThrow("closed before it reconnected");
    expect(events[events.length - 1]).toBe("closed reconnect_exhausted");
  });
});
