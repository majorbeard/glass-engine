# Configuration

Glass is configured through `GLASS_*` environment variables, read once at
startup. After changing one, recreate the container; a restart keeps the old
environment.

To see every setting, its current value and its default:

```sh
docker run --rm ghcr.io/majorbeard/glass doctor --env
```

Secrets show only as "set". The tables below list the operator settings;
`doctor --env` also lists diagnostic settings, which are for debugging and may
change between releases.

## Essentials

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_ADDR` | `:8080` | HTTP listen address. |
| `GLASS_API_TOKEN` | unset | Bearer token for the HTTP API. Required unless Glass listens on loopback only. Comma-separated to rotate: the current token first, then those being retired; every listed token works. See [deployment.md](deployment.md#authentication). |
| `GLASS_TICKET_SECRET` | unset | Secret your backend signs [session tickets](protocol.md#session-tickets) with, so a browser can start a session without the API token. Comma-separated to rotate. Unset, tickets are off. Give each Glass instance its own secret: an instance remembers only the tickets it redeemed. |
| `GLASS_CREATE_RATE_PER_MINUTE` | `120` | How many sessions (and playbacks) one client may make a minute, in bursts of up to a third more. `0` is no limit. See [protocol.md](protocol.md#rate-limits). |
| `GLASS_TICKET_RATE_PER_MINUTE` | `10` | How many session tickets one client may redeem, or try to, a minute, in bursts of up to a third more. `0` is no limit. |
| `GLASS_LINK_TTL_HOURS` | `24` | How long a link Glass returns admits new connections, unless its request sets its own. `0` is never. See [protocol.md](protocol.md#link-expiry). |
| `GLASS_MONITOR_ADDR` | unset | A monitoring port of its own: `/healthz`, `/readyz`, and `/v1/info` and `/v1/metrics` with the API token, with its own small connection limit, so a flood on the public ports can't keep you from reading them. Plain HTTP: publish it only on a private address. Needs `GLASS_API_TOKEN`. See [monitoring.md](monitoring.md#the-monitoring-port). |
| `GLASS_INSECURE_LOCAL_DEV` | `false` | Allow no token on a non-loopback address. Local Docker development only. |
| `GLASS_ALLOW_NO_SANDBOX` | `false` | Run Chrome without its sandbox where the sandbox cannot start (as root, or in a container without Glass's seccomp profile) instead of refusing to start. Removes a layer of defense against a hostile page. See [deployment.md](deployment.md#hardening). |
| `GLASS_LICENSE_KEY` | unset (Free) | Your license key. Checked at startup and periodically; an unreachable license server is retried for about 30 s at startup, and a paid tier is kept for 7 days from its last successful check. `GET /v1/info` shows the tier in effect. |
| `GLASS_LICENSE_REVALIDATE_INTERVAL_MS` | `3600000` (1 hour) | How often a paid tier is checked again. Negative turns the checks off. |
| `GLASS_LICENSE_REVALIDATE_FAILURE_GRACE_MS` | 7 days | How long a paid tier is kept while the license server can't be reached, from its last successful check. |
| `GLASS_LICENSE_CACHE_PATH` | `~/.cache/glass/license-cache.json` | File that keeps the last validated tier (never the key) across restarts. On a persistent volume (the image's `glass-cache` volume covers the default) it also survives re-creating the container. |

## Capacity

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_SESSION_CAP` | the tier's limit | Lower the concurrent-session limit (each session type separately). Can't exceed the tier's limit. |
| `GLASS_POOL_SIZE` | the session cap | Most browser processes. Lower it to cap browser sessions below the session cap. |
| `GLASS_POOL_WARM_FLOOR` | `2` | Browsers started at boot and kept ready. After a burst of sessions the pool goes back to this many: a browser whose session ends is replaced only while fewer are ready. Sessions that start together beyond it wait for a browser to start (a fraction of a second). `0` starts them on demand. |
| `GLASS_HARD_CAP_CPU_THRESHOLD_PERCENT` | `85` | Host CPU percent above which new sessions are refused. `0` turns CPU admission off. See [sizing.md](sizing.md#admission-under-load). |
| `GLASS_HARD_CAP_CPU_READMIT_PERCENT` | the threshold minus 10 | Host CPU percent below which admission resumes after it stopped. |
| `GLASS_HARD_CAP_SAMPLE_INTERVAL_MS` | `3000` | How often host CPU is sampled for admission. |
| `GLASS_HARD_CAP_SESSION_RESERVE_PERCENT` | one core | CPU each new session reserves until its own load shows. Lower it for light pages. |
| `GLASS_HARD_CAP_RESERVE_WINDOW_MS` | `20000` | How long a new session's reservation takes to fade, as its own load starts to show. |
| `GLASS_HARD_CAP_MAX_WAIT_MS` | `3000` | How long a new session waits for CPU headroom before `503`. |
| `GLASS_RELAY_MAX_VIEWERS` | `0` (no limit) | The most watching members of sessions whose members publish, at once on this engine, all such sessions together. A viewer past it is refused before it joins (close code `4503`, or `503` `viewer_limit`) and may try again later. Set it from the cost per viewer: see [sizing.md](sizing.md#viewers-of-published-streams-and-admission). |
| `GLASS_MAX_VIEWERS_PER_SESSION` | `50` | Connections one session admits. |
| `GLASS_GOMEMLIMIT_MB` | unset | Soft memory limit for the engine process. See [sizing.md](sizing.md#memory-limit-glass_gomemlimit_mb). |

## Sessions and reconnects

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_RECONNECT_GRACE_SECONDS` | `60` | How long a dropped connection is held for its client to resume. |
| `GLASS_PENDING_TTL_SECONDS` | `30` | How long a new browser session waits for its first connection. |
| `GLASS_RELAY_PENDING_TTL_SECONDS` | `600` | The same, for a session whose members publish. |
| `GLASS_RELAY_STALL_THRESHOLD_MS` | `2000` | A published track silent this long is `stalled`: its viewers are told it paused. Its publisher is never disconnected for it. |
| `GLASS_INPUT_FLOOR_IDLE_MS` | `100` | Input mode `floor`: how long the controller keeps the page after a pointer or touch event. See [concepts.md](concepts.md#several-people-in-control). |
| `GLASS_INPUT_FLOOR_KEY_IDLE_MS` | `1000` | The same after a key or wheel event. |

## Network

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_WEBRTC_UDP_PORT` | `50000` | The one UDP port every WebRTC connection shares. |
| `GLASS_WEBRTC_UDP_SOCKETS` | the CPU count, at most 8 | Sockets behind that one port (Linux, `SO_REUSEPORT`), so many connections' packets don't queue on one socket. Still one port to open. `1` is a single socket. |
| `GLASS_WEBRTC_UDP_BUFFER_BYTES` | `16777216` | Read and write buffer asked for on each of those sockets. The host kernel caps it at `net.core.rmem_max` / `wmem_max`; Glass logs the size it got and warns under 5 MB. See [deployment.md](deployment.md#many-connections). |
| `GLASS_WEBRTC_UDP_BATCH_SIZE` | `0` (off) | Packets a socket sends in one system call (`sendmmsg`, Linux). Off by default: measured, it cost a little loss and latency and gained nothing. Turn it on only if you measure a gain. |
| `GLASS_WEBRTC_UDP_BATCH_INTERVAL_US` | `500` | With batching on, the longest a packet waits for its batch, in microseconds. |
| `GLASS_BANDWIDTH_PROBING` | `true` | Probe for bandwidth at a session's start and while a stream sends less than its estimate allows, with a retransmission (RTX) stream. `false` turns it off; sessions then start at 1.5 Mbit/s. |
| `GLASS_DELAY_DETECTOR` | `trendline` | Which detector judges congestion from packet delay: `trendline` or `kalman`. |
| `GLASS_WEBRTC_NAT_1TO1_IPS` | discovered | Public address(es) to advertise, comma-separated. By default Glass discovers its public address through STUN at startup. See [deployment.md](deployment.md#public-address-and-nat). |
| `GLASS_STUN_URLS` | Google public STUN | Comma-separated STUN URLs (`stun:` or `stuns:`). Glass refuses to start on one it can't parse, and `glass doctor` fails the check. |
| `GLASS_TURN` | unset | `embedded`: Glass runs a TURN relay itself, on UDP and TCP 3478 and, with Glass's own TLS, over TLS on 443, relaying only to its own media port. Not with `GLASS_TURN_URLS`. See [deployment.md](deployment.md#turn). |
| `GLASS_TURN_ADDR` | `:3478` | Listen address of that relay, and of `glass turn`, on UDP and TCP. With no address, or a wildcard one, it listens on each of the host's addresses. |
| `GLASS_TURN_PUBLIC_PORT` | unset | The port clients are told to reach that relay at, when the host maps its port to another, as `docker run -p 13478:3478` does. The relay still listens on `GLASS_TURN_ADDR`. See [deployment.md](deployment.md#a-host-that-maps-its-ports). |
| `GLASS_TURN_PORT_FROM` | unset | The name of a variable holding that public port, for a host that sets it only inside the running container. Not with `GLASS_TURN_PUBLIC_PORT`. Glass refuses to start if the variable is unset or not a port. |
| `GLASS_TURN_HOST_FROM` | unset | The name of a variable holding the address clients are told to reach that relay at, in place of the public address found over STUN. Glass refuses to start if the variable is unset or not an address or host name. |
| `GLASS_TURN_PEERS` | unset | `glass turn` only, and required there: the engines it relays to, comma-separated, as `host[:port]` (their media port, 50000 if left out). Name the address each engine reaches the relay from. See [deployment.md](deployment.md#glasss-relay-on-its-own-host). |
| `GLASS_TURN_RELAY_PORTS` | `49152-65535` | `glass turn` only: the UDP port range of its relay sockets, `min-max`, at least 2,000 ports. Open it to the engines only. |
| `GLASS_TURN_URLS` | unset | A TURN server of your own: comma-separated TURN/TURNS URLs, each `turn:<host>:<port>` or `turns:<host>:<port>`. Glass refuses to start on one it can't parse (a missing `turn:` is the usual slip), and `glass doctor` fails the check. Needs `GLASS_TURN_SECRET`, or both `GLASS_TURN_USERNAME` and `GLASS_TURN_CREDENTIAL`: without a credential no session could connect, so Glass refuses to start and `glass doctor` fails the check. |
| `GLASS_WEBRTC_ALLOW_PRIVATE_PEERS` | `false` | Accept ICE candidates a client sends at private, loopback or link-local addresses (or mDNS `.local` names). Off, they are dropped, so a link holder can't point Glass's connectivity checks into your network; clients on a private network still connect from the packets they send, and a TURN server on the same private network keeps working. A client on the engine's own machine (loopback) needs it. Turn it on only if clients on your private network fail to connect without it. `GLASS_INSECURE_LOCAL_DEV` implies it. |
| `GLASS_TURN_SECRET` | unset | Secret shared with your TURN server (coturn's `use-auth-secret`), or the built-in relay's. Set, Glass issues every client connection its own short-lived TURN credential; Glass's own side then uses no TURN, as it reaches a client's relay by sending to it. With `GLASS_TURN=embedded` it is optional: unset, Glass makes a new one at every start. `glass turn` needs the engines' own. See [deployment.md](deployment.md#turn). |
| `GLASS_TURN_CREDENTIAL_TTL_HOURS` | `24` | How long an issued TURN credential lasts. |
| `GLASS_TURN_USERNAME`, `GLASS_TURN_CREDENTIAL` | unset | A fixed TURN credential, for Glass's own side only: it is never given to clients, so with it Glass's own relay is the only one. Ignored when `GLASS_TURN_SECRET` is set. |
| `GLASS_CORS_ORIGINS` | unset | Extra browser origins allowed, exact match, comma-separated. Loopback and private-network origins are always allowed. |
| `GLASS_TRUSTED_PROXIES` | loopback | IPs or CIDRs of reverse proxies whose `X-Forwarded-For` and `X-Forwarded-Host` are trusted. |
| `GLASS_PUBLIC_URL` | the request's own host | The address viewers reach Glass at, such as `https://glass.example.com`: the host and scheme of the signaling URLs Glass hands out. Set it behind a proxy that rewrites `Host`. See [deployment.md](deployment.md#the-address-viewers-are-given). |

## TLS

Glass's own HTTPS, in place of a proxy of your own. See
[deployment.md](deployment.md#tls).

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_TLS` | unset | `auto`: Glass gets a certificate for the host's public address from Let's Encrypt (the address, then its `nip.io` name, then its `sslip.io` one) and serves HTTPS itself. Unset, it serves plain HTTP behind your own proxy. Needs `GLASS_API_TOKEN`. |
| `GLASS_DOMAIN` | unset | A host name of your own for the certificate, in place of `GLASS_TLS=auto`; it must already point at this host. |
| `GLASS_TLS_EMAIL` | unset | An address Let's Encrypt may write to about the certificate. Optional. |
| `GLASS_TLS_ADDR` | `:443` | Listen address for HTTPS, and TURN over TLS with the built-in relay. |
| `GLASS_TLS_HTTP_ADDR` | `:80` | Listen address for the redirect from HTTP to HTTPS; `off` turns it off. Publishing it is optional. |
| `GLASS_TLS_ACME_URL` | Let's Encrypt | The ACME directory of another certificate authority (your own, or Let's Encrypt's staging) to get the certificate from. Browsers must trust that authority's root. |
| `GLASS_TLS_ACME_ROOT` | unset | A file with the root to trust for that authority's own HTTPS (its ACME directory), when the usual roots don't cover it. |

## Hosted browser

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_CAPTURE` | `auto` | How a session's picture is captured: `auto` (the first method that works on this host, checked at start), `nvidia`, `display-gpu`, `display` or `screencast`. See [sources/browser.md](sources/browser.md#how-the-picture-is-captured). |
| `GLASS_CHROME_BIN` | found on `PATH`; in Docker `/usr/local/bin/chrome-headless-shell` | Chrome or `chrome-headless-shell` binary. In Docker, the two image paths (`chrome-headless-shell`, `chrome-full`) are downloaded from Google at start; any other path is used as it is and nothing is downloaded. Every capture method but `screencast` needs the full browser, so in Docker the headless shell is replaced by `chrome-full` for them. See [deployment.md](deployment.md#docker). |
| `GLASS_EGRESS_FILTER` | `true` | Block browser connections to private networks. Each browser has a proxy of its own, so no session shares another's DNS lookups or connections. See [deployment.md](deployment.md#security-posture). |
| `GLASS_BROWSER_REUSE` | `false` | `true` gives a browser back to the pool after its session, for the next one. Off, each session gets a browser no one has used, and a used one is closed with everything it held (its clipboard among them). See [deployment.md](deployment.md#security-posture). |
| `GLASS_SITE_ISOLATION` | `true` | Chrome's site isolation, as Chrome ships: each site a page loads runs in its own renderer process. `false` turns it off to save memory on pages with frames from other sites (about 10 MB a frame), and lets those sites share a process. |
| `GLASS_AUDIO_MODE` | off | `on` streams browser audio. |
| `GLASS_STEALTH_MODE` | off | `true` injects a script into every page that hides automation signals from the page's own JavaScript: it removes `navigator.webdriver`, makes up `navigator.plugins`, `languages` and `permissions.query` answers, and reports a common GPU as the WebGL renderer. Off, the page's JavaScript sees Chrome as it is. It is no anti-bot measure: sites that check further still refuse. |
| `GLASS_MIC_POOL_CHROME_BIN` | unset | Enables microphone-capable sessions. In Docker: `/usr/local/bin/chrome-full`. |
| `GLASS_MIC_POOL_SIZE` | `1` | Most microphone-capable browsers. |
| `GLASS_MIC_POOL_WARM_FLOOR` | `0` | Microphone-capable browsers kept ready. |

## Recording

Recording is off unless `GLASS_RECORDING_DIR` is set, and it never starts by
itself. See [recording.md](recording.md).

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_RECORDING_DIR` | unset | Folder recordings are kept in; in Docker, a mounted volume the image's `glass` user can write. Unset, recording is off. |
| `GLASS_RECORDING_MAX_MB` | `2048` | A recording stops at this size. `0` is no limit. |
| `GLASS_RECORDING_MAX_MINUTES` | `120` | A recording stops after this long. `0` is no limit. |
| `GLASS_RECORDING_MAX_ACTIVE` | `4` | How many recordings may run at once. `0` is no limit. |

## Encoding

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_DEFAULT_CODEC` | `vp8` with `GLASS_VP8_SHIM_MODE=on`, else `h264` | The video codec of a browser session whose request names none: `h264`, `vp8` or `av1`. It must be available, or Glass does not start. A session can ask for its own (`codec`, see [protocol.md](protocol.md)); `GET /v1/info` lists what this host can serve. |
| `GLASS_VP8_SHIM_MODE` | off | `on` makes VP8 available to browser sessions, and the default codec when `GLASS_DEFAULT_CODEC` is not set. Members who publish send a codec the session takes. |
| `GLASS_AV1_SHIM_MODE` | off | `on` makes AV1 available to browser sessions: the sharpest picture at low bitrates, scrolled text above all, for about the CPU of H.264 on a modern host. Not every viewer decodes AV1 (Safari only with AV1 hardware). |
| `GLASS_OPENH264_MODE` | on | `off` leaves out Cisco's OpenH264 (OpenH264 Video Codec provided by Cisco Systems, Inc.): nothing is downloaded from Cisco at start, and H.264 is not available. `GLASS_VP8_SHIM_MODE=on` must be set with it, or Glass does not start; AV1 may be added, but does not replace VP8 there. GPU encoding is then unused (it encodes H.264). |
| `GLASS_NVENC_SHIM_MAX_SESSIONS` | every session with `nvidia` or `display-gpu`, else `0` | Browser sessions encoded on an NVIDIA GPU. The GPU capture methods encode on the GPU by themselves; with `screencast`, set it to encode there (`0` keeps encoding on the CPU). |
| `GLASS_OPENH264_SHIM_BIN_PATH`, `GLASS_OPENH264_LIB_PATH` | set in Docker | The H.264 encoder. Required unless `GLASS_OPENH264_MODE=off`; there is no other fallback. |
| `GLASS_VP8_SHIM_BIN_PATH`, `GLASS_AV1_SHIM_BIN_PATH`, `GLASS_NVENC_SHIM_BIN_PATH` | set in Docker | The VP8, AV1 and NVIDIA GPU encoders. |
| `GLASS_CONTENT_HINT` | `detail` | What a browser session protects when bitrate or the encoder's CPU is short: `detail` keeps the size and lowers the frame rate (text, interfaces); `motion` keeps the frame rate and lowers the size (video, games). A session can set its own on creation (`contentHint`, see [protocol.md](protocol.md)). |
| `GLASS_QUALITY_SCALER` | `false` | `true` also adapts the picture when the bitrate can't carry it; `GLASS_CONTENT_HINT` chooses how. |
| `GLASS_QUALITY_SCALER_MIN_PERCENT` | `37` | Lowest resolution scale the quality scaler may choose, in percent. |

## The session service

`glass gate` reads these, with `GLASS_TICKET_SECRET` (the engine's), `GLASS_CORS_ORIGINS`,
`GLASS_TRUSTED_PROXIES`, `GLASS_MONITOR_ADDR`, `GLASS_API_TOKEN` and the [TLS](#tls) settings. See
[deployment.md](deployment.md#the-session-service-glass-gate).

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_GATE` | unset | Who gets a session ticket: `open` (anyone, within the limits), `passphrase`, or `links` (minted with `glass gate link`). Required. |
| `GLASS_GATE_ENGINE` | unset | Required: the engine's public address, `http(s)://host[:port]`, handed to the browser with its ticket. |
| `GLASS_GATE_PASSPHRASE` | unset | The shared phrase `GLASS_GATE=passphrase` asks for. |
| `GLASS_GATE_PUBLIC` | unset | `glass gate link`: the gate's own public address, which the link points the viewer at. |
| `GLASS_GATE_VIEWER` | unset | `glass gate link`: the viewer a link opens, `http(s)://host[/path]`. Unset, the command prints the fragment alone. |
| `GLASS_GATE_ADDR` | `:8090` | Listen address without a certificate of its own. |
| `GLASS_GATE_RATE_PER_MINUTE` | `10` | Tickets one visitor may get a minute. |
| `GLASS_GATE_TOTAL_PER_MINUTE` | `120` | Tickets all visitors together may get a minute. |
| `GLASS_GATE_OWNER_SHARES` | `false` | `true`: the sessions its tickets make let their owner share them, minting links no wider than its own. See [protocol.md](protocol.md#owner-sharing). |

On the engine:

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_GATE_UPSTREAM` | unset | `glass gate` beside the engine (`host:port`), whose `POST /v1/ticket` the engine forwards, so one address and certificate serve both. The engine answers `502` `unavailable` while the gate is down. |

## Operations

| Variable | Default | Purpose |
|---|---|---|
| `GLASS_VERBOSE_LOG` | `false` | Log per-event detail that is normally off. |
| `GLASS_DEBUG_PPROF` | `false` | Serve Go profiling at `/debug/pprof/`, behind the API token. Keep it off on public hosts. |

## Settings no longer used

Left in an old environment file, these are ignored with a warning in the log:
`GLASS_ENCODER_RATE_CONTROL`, `GLASS_FORCE_KEYFRAME_MAX_BACKOFF_MS`,
`GLASS_FORCE_KEYFRAME_RECOVERY_WINDOW_MS`, `GLASS_MAX_CONCURRENT_SPAWNS`,
`GLASS_SHED_RECOVERY_QP`, `GLASS_TIER_SWITCH_RECOVERY_MAX_BACKOFF_MS`,
`GLASS_TIER_SWITCH_RECOVERY_MIN_MS` and `GLASS_TIER_SWITCH_RECOVERY_WINDOW_MS`.
These are refused: Glass does not start while one is set, and `glass doctor` fails, saying what to set instead.

- `GLASS_ENCODER_HW_ACCEL`: GPU encoding is `GLASS_NVENC_SHIM_MAX_SESSIONS` and the GPU capture methods.
- `GLASS_WEBRTC_UDP_PORT_MIN`, `GLASS_WEBRTC_UDP_PORT_MAX` (from v0.1.132): every connection shares one port, `GLASS_WEBRTC_UDP_PORT`.
- `GLASS_STEALTH_MODE_DISABLE` (from v0.1.132): the stealth script is off by default; `GLASS_STEALTH_MODE=true` turns it on.
