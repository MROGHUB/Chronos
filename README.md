# Chronos

Self-hosted timekeeping and display orchestration: master broadcast timer, stopwatch, multi-timers, world clocks,
paired displays with per-screen profiles, multiple workspaces, and mirroring to the dedicated Kairos client.

## Screenshots

![Dashboard with the master timer broadcasting to five displays](docs/screenshots/dashboard.png)

| | |
|---|---|
| **Devices and Casts**<br>![Devices and Casts](docs/screenshots/devices.png) | **Paired display showing the broadcast timer**<br>![Paired display showing the broadcast timer](docs/screenshots/display.png) |
| **Display pairing code and QR**<br>![Display pairing code and QR](docs/screenshots/pairing.png) | **Clock**<br>![Clock](docs/screenshots/clock.png) |
| **Multi-Timers**<br>![Multi-Timers](docs/screenshots/timers.png) | **World clocks**<br>![World clocks](docs/screenshots/world-clocks.png) |
| **Schedules**<br>![Schedules](docs/screenshots/schedules.png) | **Customize**<br>![Customize](docs/screenshots/customize.png) |
| **AppData and Backups**<br>![AppData and Backups](docs/screenshots/backups.png) | **Admin console**<br>![Admin console](docs/screenshots/admin.png) |

## Quick start

| Step | Command or action |
|---|---|
| 1 | `cp .env.example .env` and set `PUID`, `PGID`, `TZ` |
| 2 | `docker compose up -d --build` |
| 3 | `docker compose logs chronos` and copy the generated admin password (also in `appdata/config/initial-admin.txt`) |
| 4 | Open `http://<host>:8080`, choose **Sign in**, user `admin` |
| 5 | Admin → Workspace and users → change the password |
| 6 | On each screen open `http://<host>:8080/display` and claim the 6-digit code under Devices & Casts |

## Publish the container from GitHub

| Step | Action |
|---|---|
| 1 | Create an empty repository named `chronos` |
| 2 | Upload the contents of this folder, including `.github` |
| 3 | Settings → Actions → General → Workflow permissions → **Read and write** |
| 4 | Push to `main`, or `git tag v1.2.0 && git push origin v1.2.0` |
| 5 | The `publish` workflow tests, builds `amd64` and `arm64`, and pushes to `ghcr.io/<owner>/chronos` |
| 6 | To pull without signing in, set the package visibility to Public |

Run a published image: set `CHRONOS_IMAGE=ghcr.io/<owner>/chronos:1.2.0` in `.env`, then `docker compose pull && docker compose up -d --no-build`.

## Storage and permissions

All mutable state is in `/appdata`. Never run without that mount.

```
/appdata/{config,data,assets/{backgrounds,logos,chimes},backups,.schema-version}
```

| Platform | PUID:PGID | Suggested host path |
|---|---|---|
| Linux | `id -u` : `id -g` | `./appdata` |
| Unraid | 99:100 | `/mnt/user/appdata/chronos` |
| Synology | `id <user>` over SSH | `/volume1/docker/chronos` |
| TrueNAS SCALE | 568:568 | `/mnt/<pool>/apps/chronos` |

The container starts as root only to fix ownership of `/appdata`, then runs as `PUID:PGID`. On shares that refuse
`chown` (NFS, some ACLs), grant that user read/write on the host.

## Configuration

| Variable | Purpose |
|---|---|
| `HOST_PORT` | Host port (default 8080) |
| `APPDATA_DIR` | Data directory inside the container (default `/appdata`) |
| `ADMIN_PASSWORD` | First-boot admin password; blank generates one |
| `PUBLIC_URL` | External URL for QR codes and SSO redirects |
| `TRUST_PROXY` | `1` behind a single reverse proxy |
| `COOKIE_SECURE` | `auto`, `true` or `false` |
| `CORS_ORIGINS` | Extra origins allowed to call the API |
| `METRICS_TOKEN` | Protects `/metrics` |
| `CAST_DISCOVERY` | `true` enables Chromecast discovery (host networking) |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` |

## Upgrade, backup, restore

| Task | Steps |
|---|---|
| Upgrade | `docker compose pull && docker compose up -d`. A pre-migration snapshot is written before any schema change. Screens keep their last configuration and reconnect within seconds. |
| Automatic backup | Daily snapshot in `/appdata/backups` (14 kept) |
| Export | AppData & Backups → **Export full snapshot** |
| Restore | Choose file → **Verify (dry run)** → **Restore**. A safety snapshot is taken first. |
| Roll back | Stop the container, restore `/appdata` from before the upgrade, start the old image tag. Older images refuse newer data. |

The restart during an upgrade takes a few seconds; a single instance is not zero-downtime.
Snapshots contain password hashes, tokens' hashes and integration secrets. Store them securely.

## HTTPS

Wake Lock, Picture-in-Picture, screen capture and reliable audio need HTTPS (or `localhost`).
Set `TRUST_PROXY=1` and `PUBLIC_URL`. Caddy:

```
clock.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

nginx needs WebSocket upgrade headers:

```
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  client_max_body_size 200m;
}
```

## Displays and casting

| Target | Method |
|---|---|
| Smart TV, Fire TV, Raspberry Pi, Fully Kiosk | Open the permanent `/display/<slug>` URL |
| iPad | Add to Home Screen, then Guided Access |
| Apple TV, Android, Miracast | OS screen mirroring |
| Chromecast | Browser Cast menu, or **Send to a Cast or second screen** where the browser supports the Presentation API |
| Kairos | See [docs/KAIROS.md](docs/KAIROS.md) |

A display URL works without sign-in: treat it like a password. Delete the display to revoke it.
For Chromecast discovery set `CAST_DISCOVERY=true` and use `network_mode: host` (Linux only).

If `public/` is served by a static web server, Chronos runs in local mode: clock, stopwatch, timers and world clocks,
with no displays or admin console.

## Roles

| Role | Can |
|---|---|
| KioskViewer | View |
| Operator | Control timers and broadcast, edit displays, send messages, manage schedules |
| TenantAdmin | Operator, plus pair, clone, delete, users, API keys, branding, audit, Kairos clients |
| SuperAdmin | Everything, plus workspaces, server settings, webhooks, SSO, backups |

SSO (OpenID Connect): Admin → Server. Redirect URI `<PUBLIC_URL>/api/auth/oidc/callback`; the local username must equal the identity's email.

## Keyboard

`Ctrl/Cmd+K` palette · `Space` start/pause · `L` lap · `R` reset · `F` fullscreen · `C` customize · `S` seconds · `1` clock · `2` stopwatch · `3` timers

## Webhooks

Each request carries `X-Chronos-Event`, `X-Chronos-Delivery`, `X-Chronos-Timestamp` and
`X-Chronos-Signature: sha256=HMAC_SHA256(secret, "<timestamp>.<raw body>")`.

```js
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
const ok = signature.length === expected.length
  && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  && Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
```

Events: `device.paired`, `device.online`, `device.offline`, `device.deleted`, `alarm.fired`, `timer.finished`, `backup.restored`, `test`.

## API

Authenticate with the session cookie or `Authorization: Bearer <API key>`. SuperAdmin selects a workspace with `?tenantId=`.

| Method and path | Purpose |
|---|---|
| `POST /api/auth/login`, `/logout`, `/password`; `GET /api/auth/me` | Sessions |
| `GET /api/auth/oidc/start`, `/callback` | SSO |
| `GET /api/meta`, `/time` | Public server info and time |
| `POST /api/pair/request`, `/status`, `/claim` | Pairing |
| `GET, POST /api/devices`; `PATCH, DELETE /api/devices/:id` | Displays and clients |
| `POST /api/devices/:id/actions/{identify,reload,chime,blackout,message,clone,delete}` | Quick actions |
| `POST /api/groups/actions/:action` | Bulk actions |
| `POST /api/devices/:id/clocks/{timer,stopwatch}/{start,pause,reset,set,lap}` | Display clocks |
| `GET /api/devices/:id/qr`; `GET /api/display/:slug` | QR and display config |
| `GET /api/master`; `POST /api/master/{start,pause,reset,lap,load,broadcast}` | Master timer |
| `POST /api/kairos/clients`; `POST /api/devices/:id/token`; `GET /api/kairos/state` | Kairos |
| `GET /api/schedules`; `POST, DELETE /api/schedules/{alarms,playlists}`; `PUT /api/schedules/dim` | Schedules |
| `GET, POST /api/assets/:kind`; `DELETE /api/assets/:kind/:name` | Uploads (raw body) |
| `GET, POST, DELETE /api/tenants`, `/users`, `/apikeys`; `PATCH /api/tenant` | Administration |
| `GET, PATCH /api/settings`; `POST, DELETE /api/webhooks`; `POST /api/webhooks/test`, `/smtp/test` | Server |
| `GET /api/audit`, `/status`, `/cast/discover` | Operations |
| `GET /api/backup/export`, `/list`, `/download/:name`; `POST /api/backup/snapshot`, `/verify`, `/restore` | Backups |
| `GET /healthz`, `/readyz`, `/metrics` | Health and Prometheus |

## Development

```
npm ci
npm test
APPDATA_DIR=./appdata npm start
```
