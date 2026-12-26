# Kairos client protocol (version 1)

Kairos is a dedicated client that mirrors Chronos. It ships as its own container; this document is its contract.
Kairos is read-only: it renders what Chronos sends and cannot change anything.

## Get a token

| Method | Steps |
|---|---|
| Pre-issued | Chronos → Devices & Casts → **Add a Kairos client** → copy the token into `KAIROS_TOKEN` |
| Pairing | `POST /api/pair/request` with `{"client":"kairos"}`, show `code`, poll `POST /api/pair/status` with `{pairingId, secret}` until `claimed`, then store `token` |

The pairing response returns the token once. Lost tokens are replaced with **New token** on the client's card.
Persist the token in the Kairos container's own volume.

## What it mirrors

Set **Mirrors** on the Kairos card:

| Value | Kairos shows |
|---|---|
| Master timekeeper (default) | The master timer and its interval sequence |
| A display | That display's profile, clocks, banner, dimming, blackout and alerts |
| Its own profile | A profile edited like any display |

**Broadcast to all** overrides every source with the master timer while it is on.

## Connect

`GET /ws?client=kairos` (WebSocket) with `Authorization: Bearer krs_…`.
Browser runtimes that cannot set headers pass the subprotocol `chronos.token.krs_…`.

| Direction | Message | Meaning |
|---|---|---|
| Kairos → Chronos | `{"type":"hello","version":"1.0","viewport":"1920x1080"}` | Shown on the client card |
| Kairos → Chronos | `{"type":"time","t0":<ms>}` | Clock sync request |
| Chronos → Kairos | `{"type":"time","t0","t1","t2"}` | Offset = `((t1−t0)+(t2−t3))/2`, t3 = receive time |
| Chronos → Kairos | `{"type":"config","config":{…}}` | Full state, sent on connect and on every change |
| Chronos → Kairos | `{"type":"ring","play",…,"label","chime","volume"}` | Alarm, timer or test alert |
| Chronos → Kairos | `{"type":"identify","seconds":5}` | Flash the client name |
| Chronos → Kairos | `{"type":"reload"}` | Restart the UI |

Close code `4001` means the token was rotated; `4004` means the client was deleted. Do not retry either.
For any other close, reconnect with exponential backoff (1 s up to 30 s). The server pings every 15 s.

Polling alternative: `GET /api/kairos/state` with the bearer token returns `{protocol, serverTime, config}`.

## `config` fields

| Field | Content |
|---|---|
| `profile` | `mode`, `visual`, `face`, colors, `timeZone`, `zones`, `countdownTo`, `rotation`, `audio`, `volume`, and more |
| `clocks.timer`, `clocks.stopwatch` | `{running, anchor, elapsedBefore, durationMs, laps}`; the master timer adds `steps` and `index` |
| `banner` | `{text, expiresAt}` or `null` |
| `dim` | `{enabled, start, end, level}` or `null` |
| `blackout`, `broadcast` | Booleans |
| `mirrorOf` | `""`, `"master"` or a display id |

Timer math, using server time `now`:

```
elapsed   = elapsedBefore + (running ? now - anchor : 0)
remaining = durationMs - elapsed      // negative = overtime
```

Uploaded assets: `GET /assets/{backgrounds|logos|chimes}/{name}`.

## Container settings Kairos should accept

| Variable | Example |
|---|---|
| `CHRONOS_URL` | `http://chronos:8080` on a shared Docker network, or your HTTPS URL |
| `KAIROS_TOKEN` | `krs_…` |

If Kairos runs its UI in a browser on another origin and uses the polling endpoint, add that origin to `CORS_ORIGINS` in Chronos.

Test the connection with the reference probe: `CHRONOS_URL=… KAIROS_TOKEN=… node examples/kairos-probe.js`
