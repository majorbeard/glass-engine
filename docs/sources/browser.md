# Hosted browser

Glass runs a Chrome per session, streams its screen and audio to viewers, and
delivers their input as real input. Pages behave
as they would on a local machine: `wheel` events are real wheel events, touch
is real touch, a double-click is a real double-click.

Read [concepts.md](../concepts.md) first; this page covers only what is
specific to browser sessions.

## How the picture is captured

Each session's Chrome draws on an X display of its own, and its encoder reads
the page off that display. `GLASS_CAPTURE` picks how (`auto`, the default,
takes the first that works on the host, checked at start):

| Method | Host | Chrome draws | Encoded by |
|---|---|---|---|
| `nvidia` | NVIDIA GPU | on the GPU, through NVIDIA's X driver; the frame stays in GPU memory | NVENC |
| `display-gpu` | NVIDIA GPU where `nvidia` can't run | on the GPU | NVENC |
| `display` | any Linux host | in software | OpenH264, VP8 or AV1 |
| `screencast` | anywhere | in software, captured through Chrome's DevTools protocol | OpenH264, VP8 or AV1 |

`glass doctor` and the start log show which method `auto` chose and why each
one above it wasn't usable. A session falls back to the screencast by itself
if its display can't start, or if its viewport outgrows the display
(2560x1440; 2560x1600 at most with `nvidia`). Set `GLASS_CAPTURE=screencast` to keep the screencast for every
session: it uses less memory per session (see [sizing.md](../sizing.md)) and
the headless browser.

Compared with the screencast, a display captures a frame in a few
milliseconds instead of tens, at about half the CPU, and its input is the
display's own (below). Measurements are in
[performance.md](../performance.md#the-display-capture).

## Creating a session

```sh
curl -X POST -H "Authorization: Bearer $GLASS_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"sources": [{"kind": "browser", "url": "https://example.com"}]}' \
  https://glass.example.com/v1/sessions
```

```json
{
  "id": "9ee60523-4129-4f4a-b43a-89e14189e89f",
  "protocolVersion": 3,
  "link": {
    "id": "4776be7c9390e016",
    "url": "wss://glass.example.com/v1/sessions/9ee6…/connect?token=…",
    "rights": {"watch": "all", "publish": [], "control": "all", "owner": true}
  },
  "sources": [{
    "id": "0d6c1f4e-…",
    "kind": "browser",
    "state": "live",
    "capabilities": {
      "video": true, "navigation": true, "viewport": true, "clipboard": true,
      "pauseResume": true, "mobileEmulation": true, "inspect": true,
      "inputActions": ["back", "forward", "keydown", "keyup", "mousedown", "…"]
    },
    "contentHint": "detail",
    "codec": "h264",
    "inputMode": "floor",
    "inspect": false
  }]
}
```

Each browser source gets a browser from a pool that no session has used, and
the browser is closed when the session ends. Glass keeps a few warm
(`GLASS_POOL_WARM_FLOOR`, default 2), starts more on demand up to the session
limit, and goes back to the warm few after a burst. A session that nobody connects to within 30 s is closed so it
can't hold a browser.

A browser source's options: `url` (a page to open; checked before anything
is made, and opened after the answer, so a slow page never holds the answer
up), `audioInput` (a browser that can receive the viewer's microphone, see
[Microphone](#microphone)), `contentHint` (`"detail"` or `"motion"`: what it
protects when bitrate or CPU is short, the size for text and interfaces or the
frame rate for video and games), `codec` (`h264`, `vp8` or `av1`; one this
host can't serve is `400`), `inputMode` (`floor` or `free`, see
[concepts.md](../concepts.md#several-people-in-control)) and `inspect`. The
session's own options are `record` and `linkExpiresIn`. Each is in
[protocol.md](../protocol.md#post-v1sessions).

A session can hold more than one browser: name several in `sources`, or add
one while it runs with `POST /v1/sessions/{id}/sources`. A viewer sees each as
a source of its own.

A session outlives its viewer's page: a reload or a closed tab holds the
member for the reconnect grace (60 s by default) with its page hidden, and
the same link resumes it. See [client-sdk.md](../client-sdk.md#connection).

## Connecting a viewer

```ts
import { GlassClient } from "@glass/client";
import { mountGlassViewer } from "@glass/client/viewer";

const client = new GlassClient({ link: session.link.url });
const browser = session.sources[0].id;
mountGlassViewer(stage, client, {
  source: browser,
  onNavigation: (nav) => updateAddressBar(nav.url),
});
await client.connect();
client.source(browser).navigate("https://example.com");
```

`mountGlassViewer` renders the source's video, maps pointer coordinates to the
remote page, and captures mouse, keyboard, touch, scroll, gamepad and viewport
changes. Mount it **before** `connect()`, so the initial viewport (and whether
the viewer is a phone) reaches Glass before the first page loads.

If you build your own renderer instead, use the `track` event (or
`client.source(id).stream()`) and the input methods on the source's handle
(`mouseDown`, `dispatchKeyEvent`, `dispatchTouch`, …). See
[client-sdk.md](../client-sdk.md).

## Navigation

- `navigate(url)`, `navigateBack()`, `navigateForward()`, `refresh()`.
- The `navigation` event reports `{ url, loading, canGoBack, canGoForward }`.
- Only the session **owner** can navigate: navigation changes the page for
  every viewer. A viewer that holds control can interact with the current page
  but can't navigate away from it.
- When a page opens a popup or a new tab, Glass doesn't open it. It emits
  `newTabRequested(url)` and leaves the decision to your app (for example,
  navigate the current session there, or ignore it).
- Navigation to loopback, private and link-local addresses is refused (see
  [Security](#security)).

## Viewport and phones

The viewer reports its size on connect and on every resize; Glass resizes the
browser to match. When the viewer is a phone, it reports that too, and Glass
turns on mobile emulation (touch, mobile viewport, and the phone's own user
agent), so sites serve their mobile layout. `mountGlassViewer` does this
automatically; with a custom renderer, call `sendInitialViewport()` when the
client emits `connected` (it is dropped if sent before the connection is
open), and `setViewport()` whenever the size changes after that.

On phones, Glass also sends the positions of text fields on the page, so the
viewer can raise the on-screen keyboard when the user taps one.

## Input

| Input | Notes |
|---|---|
| Mouse | Left, right and middle buttons; modifier keys; double and triple click. |
| Wheel | Horizontal and vertical, with modifiers, at the cursor position. On a display, in whole wheel steps, as a mouse wheel sends them. |
| Keyboard | `key`, `code` and modifiers, as the viewer's browser reports them. On a display, a character is typed as the viewer typed it, whatever its keyboard layout. |
| Touch | Up to 5 touch points, as real touch events. |
| Gamepad | Mapped to keyboard and mouse input by the viewer (`gamepadMapping` option). |

On a display the mouse, wheel and keyboard are the display's own input
devices, so the page can't tell them from a local user's: Chrome scrolls a
wheel step itself without waiting for the page, and modifier combinations
such as Shift+wheel behave as they do locally. Touch, and all input on the
screencast, go through Chrome's input events.

Input is accepted only from a member that holds the source's input
([concepts.md](../concepts.md#owner-and-control-handoff)). With several
connections in control, the session's input mode decides whose input reaches
the page ([concepts.md](../concepts.md#several-people-in-control)). Input
Glass can't accept (no control, navigation from a non-owner, too fast,
out-of-range coordinates, too many touch points) is dropped and reported to
the sender; the SDK fires `inputDropped`
([client-sdk.md](../client-sdk.md#control)).

Your backend can also send input to a session without a WebRTC connection:

```sh
curl -X POST -H "Authorization: Bearer $GLASS_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"type": "mousedown", "data": {"x": 100, "y": 200}}' \
  http://glass.example.com/v1/sessions/$ID/sources/$SOURCE/input
```

`$SOURCE` is the browser's `id` from the session's `sources`. The endpoint
accepts the same `type` and `data` as the DataChannel input messages in
[protocol.md](../protocol.md#datachannel-input-client--glass) and answers
`202`. It goes straight to the page, whoever has control, unless the body
also has `"floor": true`: then it waits like one more person in control, up to
`"wait"` ms (2000 by default, at most 10000) for whoever has the page to
pause, and answers `409` (`floor_taken`) if they don't. `429` means too fast;
a `navigate` to a refused address is `400` (`navigation_not_allowed`), and a
paste over 60 KiB or a key name over 1000 bytes is `400` (`bad_request`),
with the reason in `error`.

## Clipboard

- `copyText()` asks Glass for the page's current text selection; it arrives
  as the `clipboardText` event.
- `pasteText(text)` inserts text at the page's focus, at most 60 KiB of
  UTF-8. A longer paste is dropped, and `inputDropped` fires with code
  `invalid`.

Clipboard access always goes through these calls; the remote page never
reads the viewer's clipboard directly.

## Downloads

When a page downloads a file, Glass saves it on the server and emits
`downloadReady(filename, guid)`. Nothing lands on the viewer's device unless
your app acts on it: show a prompt, and on the user's click open
`client.source(id).downloadUrl(guid)`. A download nobody collects is deleted after
10 minutes. At most 5 downloads per session can be in progress or waiting
to be collected at once; a sixth is refused until one is collected or
expires. A
PDF is downloaded too, not opened in Chrome's PDF viewer.

## Uploads

When the page opens a file picker (`<input type="file">`), Glass emits
`fileChooserOpened(multiple)`. Show the user a local file picker and pass the
result to `client.source(id).uploadFiles(files)`. If nobody answers within 60 s, the
remote picker is cancelled and `fileChooserClosed` fires.

## Dialogs

A page's `alert`, `confirm`, `prompt` or "leave this page?" dialog stops its
scripts until someone answers. Every viewer gets the `dialog` event, with the
page's text. On a display (every capture method but the screencast) Chrome
draws the dialog in the video and ordinary input answers it. With the
screencast the video shows only the page, so show the dialog in your app and answer with `client.source(id).answerDialog(accept, text?)`.
The reference viewer does this. Your backend can answer through the API
instead: see [page-inspection.md](../page-inspection.md#dialogs). Glass
never answers a dialog on its own.

## Audio

Start Glass with `GLASS_AUDIO_MODE=on` to stream the browser's sound. Each
session then gets an Opus audio track, shared by all its viewers. With audio
off, the session has no audio track. Each session's browser has its own sound server,
so the track carries that browser's sound and nothing of another session's.

## Microphone

A page can ask for the microphone (`getUserMedia({audio: true})`). With a
microphone-capable session, Glass holds the page's request and asks the
viewers:

1. The operator enables a microphone-capable browser pool:
   `GLASS_MIC_POOL_CHROME_BIN=/usr/local/bin/chrome-full` (included in the
   Docker image) and `GLASS_MIC_POOL_SIZE` (default 1).
2. Your backend creates the session with `{"audioInput": true}`
   (`createGlassSession({ baseUrl, apiToken, audioInput: true })` in the SDK).
3. When the page asks, every viewer gets `micAccessRequested(origin)`. The first
   answer wins: `grantMicAccess()` captures the viewer's own microphone and
   sends it to the page; `denyMicAccess()` refuses. No answer within 60 s
   counts as a refusal.

The browser itself enforces the answer: the page's origin is refused the
microphone until a viewer grants it, so a page that bypasses the request
gets nothing. The origin the viewers are shown is the page's top-level
origin as the browser reports it, not one the page names. A grant holds for
that origin for the rest of the session, as "allow" does in a desktop
browser; another origin asks again, and a refusal stays a refusal. A page
only ever sees its own session's microphone.

## Developer console

The page's own `console.log`, `warn`, `error` and uncaught exceptions arrive as
the `consoleMessage(level, text)` event: useful for showing what a site's
scripts are doing without DevTools access.

## Page inspection

Your backend can read the page's structure (its controls, names, positions,
focus), act on it with real input, and watch its events through the API, on
a session created with `"inspect": true`. See
[page-inspection.md](../page-inspection.md).

## Security

- **Egress filter (on by default).** Every browser connects to the network
  through a local proxy that refuses connections to loopback, private and
  link-local addresses, including the cloud metadata endpoint, so a page can't
  reach your internal network. Keep it on unless you trust every page your
  users will open (`GLASS_EGRESS_FILTER=false` disables it).
- **Chrome sandbox.** Chrome runs with its sandbox where the host allows it.
  See [deployment.md](../deployment.md#security-posture).
- **Isolation between sessions.** Each session gets a browser no session has
  used, closed with everything it held when the session ends, and its own
  egress proxy (no DNS lookups or connections shared with another session)
  and its own sound server (no sound or microphone shared with another
  session).
  Within it, each site a page loads runs in its own renderer process (Chrome's
  site isolation). `GLASS_BROWSER_REUSE=true` and `GLASS_SITE_ISOLATION=false`
  turn these off; see [configuration.md](../configuration.md).

## Recording

A session can be recorded and played back; every viewer is told. See
[recording.md](../recording.md).

## Limits worth knowing

- **Sites that block cloud IP addresses.** Some sites (major video
  platforms in particular) refuse or challenge traffic from datacenter IP
  ranges, and may also check the browser itself. This comes from the site,
  not from Glass. Glass has no setting to send page traffic out through
  another address. `GLASS_STEALTH_MODE` (off by default) hides the usual
  automation signals from the page's JavaScript, but it is no anti-bot
  measure ([configuration.md](../configuration.md#hosted-browser)).
- **GPU-heavy pages.** Without a GPU, Chrome renders WebGL in software, which
  costs CPU and can be slow on 3D-heavy pages.
- **DRM-protected video** (streaming services that use Widevine) doesn't
  play: the browser's Widevine module is removed.
- **Dragging files from the viewer's desktop into the page** isn't supported.
  Use the upload flow above.
- **A right- or middle-button drag** on the screencast arrives at the page
  as a left-button drag between the correct press and release events. On a
  display it arrives as it was made.
- **AltGr characters from Windows viewers** (such as `@` on a German
  keyboard) aren't typed on a display: Windows reports AltGr as Ctrl+Alt,
  so the key arrives as a shortcut.
- **On a phone, a text field inside an iframe from another site** (an
  embedded payment form, say) doesn't keep the on-screen keyboard up: Glass
  can't see that the field has focus.
