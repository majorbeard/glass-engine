// AudioInput: the operator's microphone. See GlassClient (index.ts) for the public API.

import type { ClientCore } from "./core";

// The microphone line a hosted browser takes from its member: send-only, with
// no track until a person grants the microphone, when grantMicAccess() puts
// it there with replaceTrack(), with no new negotiation. The client makes the
// offer, so the line is send-only whether or not it has a track. Making a
// track of silence for it here would wait for the sound device: in Chrome a
// new AudioContext does not return until the sound server answers, and the
// join would wait with it.
export function attachMicLine(c: ClientCore, pc: RTCPeerConnection): void {
  c.micSender = pc.addTransceiver("audio", { direction: "sendonly" }).sender;
}

// See GlassClient.grantMicAccess.
export async function grantMicAccess(c: ClientCore): Promise<void> {
  if (!c.micSender) {
    denyMicAccess(c);
    throw new Error("no pending mic access request to grant");
  }
  let track: MediaStreamTrack | undefined;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    track = stream.getAudioTracks()[0];
    if (!track) throw new Error("getUserMedia({audio:true}) produced no audio track");
    await c.micSender.replaceTrack(track);
  } catch (err) {
    track?.stop();
    denyMicAccess(c);
    throw err;
  }
  // A repeat grant replaces the previous track on the sender; release it.
  stopMicTrack(c);
  c.micTrack = track;
  if (c.ws && c.signalingConnected) {
    c.ws.send(JSON.stringify({ type: "mic_granted" }));
  }
}

// See GlassClient.denyMicAccess.
export function denyMicAccess(c: ClientCore): void {
  stopMicTrack(c);
  if (c.ws && c.signalingConnected) {
    c.ws.send(JSON.stringify({ type: "mic_denied" }));
  }
}

export function stopMicTrack(c: ClientCore): void {
  if (c.micTrack) {
    c.micTrack.stop();
    c.micTrack = null;
  }
}
