# Silentmode — File Transfer Demo

> **This is one of four solutions built for the same problem.** Each explores a different
> technology stack so they can be compared side by side:
>
> | Repo | Stack | Notes |
> |---|---|---|
> | `silentmode` ← **(this one)** | Node.js + Express + ws | Docker Compose, live dashboard, pause/resume demo |
> | `silentmode-pure` | Node.js, zero dependencies | Everything built from scratch using only Node built-ins |
> | `silentmode-php` | PHP, vanilla | Server-side PHP without a framework |
> | `silentmode-php-laravel` | PHP + Laravel + Vite | Full framework, closest to a production-ready structure |

---

## The problem

Imagine you have software running at multiple restaurant locations. Each location has its own
local network — private, behind a router, not reachable from the outside world. But you,
sitting on a cloud server, need to grab a file from any of them at any time.

You can't just call them directly. The firewall won't allow it.

The usual workaround is to ask the client to *push* the file to you. But that means the client
decides when to send it — you lose control of timing.

This demo flips that. The client stays connected to the server at all times, waiting. When the
server wants a file, it simply asks over that existing connection. The server stays in control,
the client just responds.

---

## Wait — if the client is behind a private network, how can the server send it anything?

This is the key insight of the whole design.

The server never calls the client directly. Instead, **the client calls the server first** —
and that connection is kept open permanently. Once it's open, both sides can send messages
freely in either direction, for as long as the connection lives.

Think of it like a phone call. You can't call someone if you don't know their number. But if
*they* call *you*, you can talk back — and you can ask them to do things — for the entire
duration of that call. The private network restriction only applies to who can *initiate* the
call, not to who can *speak* once it's open.

```
Private network                         Internet
(restaurant)                            (cloud server)
────────────                            ─────────────

Client boots up
  │
  │  "I'll call the server"
  └────────── WebSocket connect ──────▶  Server accepts
              connection stays open
                      ◀────────────────  "Send me the file"   ← server speaks back
  "OK, here it is"
  └────────── streams file ───────────▶  Server receives it
```

This is how most real-time apps work — chat apps, live dashboards, multiplayer games. The
client opens a persistent connection on startup, and the server uses that line whenever it
needs to say something. The private network is never an obstacle because the client is always
the one who opened the door.

---

## How multiple clients work simultaneously

Each client maintains its own dedicated, independent connection to the server. When
`restaurant-01` connects, the server opens a channel specifically for that client and labels
it with its ID. When `restaurant-02` connects, a separate channel is opened for it. They
never interfere with each other.

```
restaurant-01 ────── channel A ──────▶ ┐
restaurant-02 ────── channel B ──────▶ ├─ Server
restaurant-03 ────── channel C ──────▶ ┘
```

The server can talk to any of them independently — triggering a download from `restaurant-02`
has no effect on the transfers happening on `restaurant-01` or `restaurant-03`.

**The client is always running.** It starts up when the machine boots and stays connected
indefinitely. It sits idle and uses almost no resources until the server asks for something.
If the connection ever drops — network blip, router restart — the client automatically
reconnects after a few seconds and picks up any paused transfers from where they left off.

---

## How it works (without the jargon)

**Step 1 — Client generates the file**

The client (running at the restaurant) generates or prepares a file and stores it locally on
disk. It then connects to the server and says: *"I'm restaurant-01, I'm online and ready."*

**Step 2 — Server decides when to download**

The server doesn't download immediately. It waits until something (a person, a scheduled job,
or a button click on the dashboard) triggers it. The server is always in control of the timing.

**Step 3 — Server asks the client to start streaming**

When ready, the server sends a message to the client over the existing connection:
*"Send me that file."*

**Step 4 — Client reads and breaks the file into chunks**

The client opens the file and starts reading it in small pieces (64 KB at a time by default).
It sends the first chunk to the server immediately.

**Step 5 — Server downloads chunk by chunk**

The server receives each chunk and writes it to disk. After saving each one, it replies:
*"Got it — send the next one."* The client only sends the next chunk after receiving that
confirmation. This keeps everything in sync and prevents the client from flooding the server.

**Step 6 — Client signals it's done**

After sending the last chunk, the client tells the server: *"That was the last one."* The
server closes the file and replies: *"Download complete."*

```
Client (restaurant)                     Server (cloud)
───────────────────                     ──────────────
File is ready
Connects to server   ────────────────▶  "restaurant-01 is online"
Stays connected, idle

                      ◀────────────────  "Send me the file"

Reads chunk 1
Sends chunk 1        ────────────────▶  Saves chunk 1 to disk
                      ◀────────────────  "Got it, send more"

Reads chunk 2
Sends chunk 2        ────────────────▶  Saves chunk 2 to disk
                      ◀────────────────  "Got it, send more"

... repeats for every chunk ...

Sends last chunk     ────────────────▶  Saves last chunk
"That's all of it"   ────────────────▶  Closes the file
                      ◀────────────────  "Download complete ✓"
```

**What happens if the connection drops mid-transfer?**

The server remembers exactly how many bytes it already saved. When the client reconnects,
the server says *"start from byte 52,428,800"* — and the client skips ahead to that point in
the file and continues from there. Nothing is re-sent from the beginning.

---

## What it does

This demo simulates three branch offices as Docker containers, each watching a local folder.
When a new file appears, the client streams it to the server automatically. The server saves
each file organised by `client-id / year / month / filename` and broadcasts live progress
updates to anyone watching the dashboard.

The dashboard lets you:

- See which clients are connected and what files they have
- Trigger a download of any individual file on demand
- Watch a real-time progress bar as each file streams in
- **Pause** a transfer mid-stream and **Continue** it later — the transfer picks up from the
  exact byte it stopped at, nothing is re-sent
- See completed downloads with chunk count, transfer duration, and file size
- Save any completed file directly to your browser with the **↓ Save** button

---

## How to run it

**Prerequisites:** Docker and Docker Compose installed. That's it.

```bash
docker-compose up --build
```

Then open **http://localhost:3000** in your browser.

Each client container seeds its own demo files on startup — daily CSV sales reports and a
100 MB binary archive — so there is nothing to prepare beforehand.

To stop and clean up:

```bash
docker-compose down
```

Every time the server starts, the downloads folder is wiped automatically so each run is a
clean slate.

---

## What's running inside Docker

The Compose stack starts four containers on a shared private network:

| Container | What it does |
|---|---|
| `silentmode-server` | Express + WebSocket server; serves the dashboard; saves incoming files |
| `silentmode-client-01` | Watches `./data/client-01` and streams files to the server |
| `silentmode-client-02` | Watches `./data/client-02` and streams files to the server |
| `silentmode-client-03` | Watches `./data/client-03` and streams files to the server |

The source code is mounted directly into the containers, so any edits you make on the host
are reflected immediately — the server restarts itself on save via nodemon.

Downloaded files appear in `./downloads`, organised as `client-id / year / month / filename`.

---

## Trying out pause and resume

1. Click **Download** on the 100 MB archive file for any client.
2. Watch the progress bar start moving.
3. Click **Pause** — the bar freezes, the status pill turns amber.
4. The client disconnects and reconnects, but because this was a manual pause the server
   holds the transfer at exactly the byte it stopped.
5. Click **Continue** whenever you're ready — the transfer resumes from where it left off.
   No data is re-sent.

If a client loses its connection accidentally (network drop, container restart), the server
also pauses those transfers automatically and resumes them as soon as the client reconnects
— without any user action needed.

---

## Trying out the file watcher

Drop any file into `./data/client-01` (or 02, or 03) while the stack is running. The client
detects it within a second and automatically starts streaming it to the server. You'll see the
new file appear in the dashboard and a transfer begin — no restart required.

---

## Configuration

All environment variables are documented in `.env.example`. The main ones to know about:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port the server listens on |
| `DOWNLOAD_DIR` | `/downloads` | Where incoming files are saved |
| `CHUNK_DELAY_MS` | `25` | Artificial delay between chunks (ms). Slows transfers for the demo — set to `0` for full speed. At 64 KB chunks, 25 ms gives ~39 s for a 100 MB file. |
| `CLIENT_ID` | `client-01` | Name of the client shown in the dashboard |
| `FILES_DIR` | `/data` | Folder the client watches for files to stream |

---

## Project layout

```
silentmode/
├── app/                   ← server source (Express + WebSocket)
│   ├── src/
│   │   ├── server.js          main server, REST API, WS handler
│   │   └── transferManager.js transfer state, file writing, pause/resume logic
│   └── public/
│       └── index.html         live dashboard (Alpine.js, no build step)
├── client/
│   └── client.js          ← client source (ws + chokidar file watcher)
├── data/
│   ├── client-01/         ← seeded demo files for client 01
│   ├── client-02/
│   └── client-03/
├── docker/
│   ├── Dockerfile             server image
│   ├── Dockerfile.client      client image
│   ├── entrypoint.sh          server startup (clears downloads, starts nodemon)
│   └── client-entrypoint.sh   client startup (installs deps, starts node)
├── scripts/
│   └── seed-files.js      ← generates demo CSV reports + 100 MB archive
├── docker-compose.yml
└── .env.example
```

---

## Why this approach

The goal was a demo that can be presented live with minimal setup. The key choices were:

- **Docker Compose** — one command starts all four containers. No manual setup on each "client machine".
- **WebSocket** — a well-understood, browser-native protocol. The same connection used for the transfer also pushes live progress updates to the dashboard.
- **Resume built-in** — partial files are kept on disk. Reconnects automatically continue from where they left off, which matters with 100 MB+ files over unstable connections.
- **Chunk throttle** — an artificial `CHUNK_DELAY_MS` delay makes the transfer slow enough to demonstrate pause/resume clearly without actually having a slow network.

The trade-offs are intentional for a demo: state is in memory (restarts lose progress),
there is no authentication, and base64 chunking is not the most efficient transport. A
production version would address all of these — but for showing the concept clearly, this
does the job.
