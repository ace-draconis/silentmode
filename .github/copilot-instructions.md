# Copilot Instructions

## Project Overview

**Silentmode** is a Node.js file-transfer demo that streams files from on-premise
clients to a central server over persistent WebSocket connections. It is designed
to show chunked binary streaming, live progress tracking, and pause/resume
capability in a self-contained Docker Compose environment.

There is **no database**. All transfer state is held in memory on the server for
the lifetime of the process. The downloads directory is wiped on every server
start — this is intentional for demo resets.

---

## Architecture

```
docker-compose network: silentmode-net
┌────────────────────────────────────────────────────────────┐
│  silentmode-server  (port 3000)                            │
│  ┌───────────────────────────────────────────────────────┐ │
│  │  Express HTTP  ──  REST API + static dashboard        │ │
│  │  ws WebSocket  ──  chunked file streaming             │ │
│  │  transferManager.js  ──  in-memory transfer state     │ │
│  └───────────────────────────────────────────────────────┘ │
│           ▲  WebSocket  ▲  WebSocket  ▲  WebSocket         │
│  client-01│    client-02│    client-03│                     │
│  chokidar watches ./data/client-0x                         │
└────────────────────────────────────────────────────────────┘
       ▲                        ▲
  volume mount              volume mount
  ./app (server src)        ./data/client-0x (demo files)
  ./client (client src)     ./downloads (server saves here)
```

---

## Key Design Decisions

| Concern | Decision |
|---|---|
| Runtime | Node.js 22, ESM (`"type": "module"`) throughout |
| Server framework | Express 4 + `ws` WebSocket library |
| Client file watching | `chokidar` — auto-pushes new files without polling |
| Transfer protocol | JSON messages over WebSocket; file data as base64 chunks |
| Back-pressure | Client sends one chunk and waits for `ack` before sending the next |
| Stable file IDs | SHA-256 of the absolute path, truncated to 16 hex chars |
| Resume | Server tracks `bytesReceived`; on resume it sends `resumeOffset` to the client |
| Pause (manual) | `pauseTransfer(id, true)` sets `manualPause: true`; server does **not** auto-resume on reconnect — user must click Continue |
| Pause (disconnect) | `manualPause: false`; server auto-resumes on next client reconnect |
| Transfer state | In-memory `Map<transferId, Transfer>` in `transferManager.js` |
| Dashboard | Single `index.html` with Alpine.js 3.14.1 (CDN); no build step |
| Demo reset | Server entrypoint wipes `DOWNLOAD_DIR` on every container start |
| Hot reload | Server runs under nodemon; `./app` is bind-mounted; changes apply instantly |
| Throttle | `CHUNK_DELAY_MS` env var adds artificial sleep between chunks (default 25 ms) — 100 MB takes ~39 s, long enough to demo pause/resume |

---

## File & Directory Layout

```
silentmode/
├── .github/
│   └── copilot-instructions.md   ← this file
├── app/                          ← server source (bind-mounted into container)
│   ├── src/
│   │   ├── server.js             Express + ws server, REST API, WS message handlers
│   │   └── transferManager.js    Transfer state, file writing, pause/resume logic
│   ├── public/
│   │   └── index.html            Live dashboard (Alpine.js, no build step)
│   └── package.json              dependencies: express, ws  |  dev: nodemon
├── client/                       ← client source (bind-mounted into all client containers)
│   ├── client.js                 Chokidar watcher, WS connection, chunked streaming
│   └── package.json              dependencies: ws, chokidar
├── data/
│   ├── client-01/                seeded demo files for client-01
│   ├── client-02/
│   └── client-03/
├── downloads/                    server writes received files here (wiped on start)
├── docker/
│   ├── Dockerfile                server image (node:22-bookworm-slim)
│   ├── Dockerfile.client         client image (node:22-bookworm-slim)
│   ├── entrypoint.sh             server startup: wipe downloads → npm install → nodemon
│   └── client-entrypoint.sh     client startup: npm install → node client.js
├── scripts/
│   └── seed-files.js             generates year/month CSV reports + 100 MiB binary archive
├── docker-compose.yml            1 server + 3 clients on silentmode-net bridge
├── .env                          actual secrets (never committed)
└── .env.example                  committed template
```

---

## WebSocket Protocol

All messages are JSON.

### Server → Client

| Message type | When sent | Key fields |
|---|---|---|
| `request_file` | Pull mode — server asks client to stream a file | `transferId`, `fileId`, `resumeOffset` |
| `start_push` | Push mode — server acknowledges a `push_file` request | `transferId`, `fileId`, `resumeOffset` |
| `ack` | After each chunk is written to disk | `transferId`, `bytesReceived` |
| `transfer_complete` | After the final `complete` message is processed | `transferId` |

### Client → Server

| Message type | When sent | Key fields |
|---|---|---|
| `register` | On connect | `clientId`, `files[]` |
| `file_list_update` | When chokidar detects a new/removed file | `clientId`, `files[]` |
| `push_file` | Auto-push of a new file | `clientId`, `fileId`, `relPath`, `filename`, `size` |
| `chunk` | One chunk of file data | `transferId`, `offset`, `data` (base64), `size` |
| `complete` | After all bytes sent | `transferId`, `totalBytes` |

### Dashboard → Server

| Message type | When sent |
|---|---|
| `dashboard` | On WS open — registers the browser as a dashboard listener |

### Server → Dashboard (broadcasts)

| Message type | Trigger |
|---|---|
| `init` | On dashboard connect — full snapshot of clients, files, transfers |
| `client_list` | Any client connects or disconnects |
| `client_files` | Client registers or updates its file list |
| `transfer_progress` | Every chunk ack, pause, resume, or completion |

---

## REST API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/download` | Pull mode — body `{ clientId, fileId }` — tells client to stream the file |
| `POST` | `/pause/:transferId` | Manually pause an in-progress transfer |
| `POST` | `/resume/:transferId` | Resume a manually paused transfer |
| `GET` | `/serve-file/:transferId` | Stream a completed file to the browser as a download |
| `GET` | `/transfer/:transferId` | JSON summary of one transfer |
| `GET` | `/transfers` | JSON list of all transfers |
| `GET` | `/clients` | JSON list of connected clients |
| `GET` | `/client/:clientId/files` | JSON file list for one client |

---

## Transfer Object Shape

```js
{
  transferId:    string,   // UUID
  clientId:      string,
  fileId:        string,   // SHA-256 of absolute path, first 16 hex chars
  relPath:       string,   // e.g. "2026/03/sales-2026-03-01.csv"
  filename:      string,
  fileSize:      number,   // bytes; 0 if unknown
  bytesReceived: number,
  chunkCount:    number,
  destPath:      string,   // absolute path on server
  status:        'in_progress' | 'paused' | 'complete' | 'error',
  manualPause:   boolean,  // true = user-triggered pause; false = disconnect pause
  createdAt:     Date,
  updatedAt:     Date,
  completedAt:   Date | null,
}
```

---

## Docker Compose Setup

```
silentmode-server     — ./docker/Dockerfile        — port 3000:3000
silentmode-client-01  — ./docker/Dockerfile.client — CLIENT_ID=client-01
silentmode-client-02  — ./docker/Dockerfile.client — CLIENT_ID=client-02
silentmode-client-03  — ./docker/Dockerfile.client — CLIENT_ID=client-03
```

Each client has an **anonymous named volume** for its `node_modules`
(`client_01_modules`, etc.) so the bind-mounted source directory does not
shadow the container's installed packages.

---

## Environment Variables

| Variable | Default | Used by | Purpose |
|---|---|---|---|
| `NODE_ENV` | `development` | server | Node environment |
| `PORT` | `3000` | server | HTTP/WS listen port |
| `DOWNLOAD_DIR` | `/downloads` | server | Where received files are saved |
| `CLIENT_ID` | `client-01` | client | Identity shown in the dashboard |
| `SERVER_URL` | `ws://localhost:3000` | client | WebSocket URL of the server |
| `FILES_DIR` | `/data` | client | Directory the client watches |
| `CHUNK_SIZE` | `65536` | client | Bytes per chunk (64 KiB) |
| `CHUNK_DELAY_MS` | `25` | client | Artificial sleep between chunks (ms) |
| `RECONNECT_MS` | `3000` | client | Reconnect delay after disconnect |

---

## Demo Files

`scripts/seed-files.js <outputDir> <clientLabel>` generates:

- Daily CSV sales reports for the past 60 days organised as `<year>/<month>/sales-<date>.csv`
- One 100 MiB binary archive `data-archive-<year>-<month>.bin` in the previous month's
  folder — used to demo the progress bar and pause/resume over a long transfer

Seed each client before the first `docker-compose up`:

```bash
node scripts/seed-files.js ./data/client-01 client-01
node scripts/seed-files.js ./data/client-02 client-02
node scripts/seed-files.js ./data/client-03 client-03
```

---

## Starting & Resetting

```bash
# Start (or restart with a clean downloads dir)
docker-compose up --build

# Stop
docker-compose down
```

The server entrypoint always runs `rm -rf $DOWNLOAD_DIR` then `mkdir -p $DOWNLOAD_DIR`
before nodemon starts, so every `docker-compose up` is a clean demo run.

---

## Dashboard Behaviour

- **On-Premise Clients** card — lists connected clients with their file counts.
  Each file has a **Download** button (becomes **✓ Downloaded** once a completed
  transfer exists for that file).
- **Active Transfers** card — shows in-progress and paused transfers with a live
  progress bar, bytes received / total, status pill, and Pause / Continue buttons.
  - Progress bar shimmer animation runs even when `fileSize` is unknown (bar stays at 100% width).
  - **Pause** uses `x-if` (not `x-show`) to avoid Alpine rendering both buttons at once.
- **Downloaded Files** card — completed transfers with filename, client, size,
  chunk count, duration, time-since, and a **↓ Save** link to `GET /serve-file/:id`.

Alpine.js state refreshes every 5 s to keep "X ago" timestamps current.

---

## Coding Standards

- All modules use ESM (`import`/`export`); no CommonJS `require`.
- All exported functions and typedefs have JSDoc comments.
- `async/await` over raw promise chains.
- Prefer named exports; avoid default exports.
- Never hard-code credentials, ports, or paths — always read from `process.env`.
- Do not copy `.env` into Docker image layers.

---

## What Copilot Should NOT Do

- Do not add a database — transfer state is intentionally in-memory.
- Do not convert to CommonJS (`require`) — the whole project is ESM.
- Do not copy `./app` or `./client` source into Docker images for development builds.
- Do not copy `.env` into Docker image layers.
- Do not suggest splitting into more containers than the current 4.
- Do not add a build step to the dashboard — it must remain a single static `index.html`.
- Do not remove the `CHUNK_DELAY_MS` throttle — it exists intentionally for demos.
- Do not remove the downloads-wipe from `entrypoint.sh` — it is the demo reset mechanism.
- Do not use `x-show` for mutually exclusive UI states inside `x-for` loops — use `x-if`.
