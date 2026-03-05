/**
 * @file client.js
 * On-premise WebSocket client — Express-ecosystem version (ws + chokidar).
 *
 * Behaviour:
 *  - On startup: scans FILES_DIR recursively and registers all files with the
 *    server, assigning each a stable fileId (SHA-256 of absolute path).
 *  - Auto-push: chokidar watches FILES_DIR.  Any new file that appears is
 *    automatically streamed to the server without waiting for a server request.
 *  - Pull mode: server may also ask for any registered file via `request_file`.
 *  - Resume: if a transfer is interrupted, it continues from the last
 *    acknowledged byte on reconnect.
 *
 * Environment variables:
 *   SERVER_URL   - WebSocket URL of the server      (default: ws://localhost:3000)
 *   CLIENT_ID    - Unique identifier for this client (default: hostname)
 *   FILES_DIR    - Root directory to watch           (default: ~/silentmode-files)
 *   CHUNK_SIZE   - Bytes per chunk                   (default: 65536 = 64 KiB)
 *   RECONNECT_MS - Reconnect delay in ms             (default: 3000)
 */

import WebSocket from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import chokidar from 'chokidar';

const SERVER_URL    = process.env.SERVER_URL    ?? 'ws://localhost:3000';
const CLIENT_ID     = process.env.CLIENT_ID     ?? `client-${os.hostname()}`;
const FILES_DIR     = (process.env.FILES_DIR    ?? path.join(os.homedir(), 'silentmode-files')).replace(/^~/, os.homedir());
const CHUNK_SIZE    = parseInt(process.env.CHUNK_SIZE    ?? '65536', 10);
const RECONNECT_MS  = parseInt(process.env.RECONNECT_MS  ?? '3000',  10);
/** Artificial inter-chunk delay in ms — set > 0 to slow transfers for demos. */
const CHUNK_DELAY_MS = parseInt(process.env.CHUNK_DELAY_MS ?? '0', 10);

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @type {WebSocket | null} */
let ws = null;

/**
 * File registry.
 *
 * @typedef {{ fileId: string, name: string, relPath: string, size: number, absolutePath: string }} FileEntry
 * @type {Map<string, FileEntry>}  fileId → entry
 */
const fileRegistry = new Map();

/**
 * Active in-flight streams — used to abort on disconnect.
 * @type {Map<string, { abort: () => void }>}
 */
const activeStreams = new Map();

/**
 * Files that were detected while disconnected — queued for auto-push
 * on the next successful connection.
 * @type {Set<string>}  absolute paths
 */
const pendingPush = new Set();

// ─── File registry ────────────────────────────────────────────────────────────

/**
 * Derives a stable fileId from the absolute path.
 *
 * @param {string} absolutePath
 * @returns {string}
 */
function makeFileId(absolutePath) {
  return crypto.createHash('sha256').update(absolutePath).digest('hex').slice(0, 16);
}

/**
 * Adds or refreshes a file in the registry.
 *
 * @param {string} absolutePath
 * @returns {FileEntry | null}
 */
function registerFile(absolutePath) {
  try {
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile()) return null;
    const fileId   = makeFileId(absolutePath);
    const name     = path.basename(absolutePath);
    const relPath  = path.relative(FILES_DIR, absolutePath);
    const entry    = { fileId, name, relPath, size: stat.size, absolutePath };
    fileRegistry.set(fileId, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Removes a file from the registry.
 *
 * @param {string} absolutePath
 */
function unregisterFile(absolutePath) {
  const fileId = makeFileId(absolutePath);
  if (fileRegistry.delete(fileId)) {
    console.log(`[files] Removed from registry: ${path.relative(FILES_DIR, absolutePath)}`);
  }
}

/**
 * Serialisable file list for sending over WS.
 *
 * @returns {{ fileId: string, name: string, relPath: string, size: number }[]}
 */
function fileList() {
  return [...fileRegistry.values()].map(({ fileId, name, relPath, size }) => ({ fileId, name, relPath, size }));
}

// ─── Startup scan ─────────────────────────────────────────────────────────────

/**
 * Ensures FILES_DIR exists and scans all files into the registry.
 */
function scanDirectory() {
  fs.mkdirSync(FILES_DIR, { recursive: true });

  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { scan(abs); continue; }
      if (entry.isFile()) registerFile(abs);
    }
  };

  scan(FILES_DIR);
  console.log(`[files] Scanned "${FILES_DIR}" — ${fileRegistry.size} file(s) found`);
}

// ─── Chokidar watcher ─────────────────────────────────────────────────────────

/**
 * Starts watching FILES_DIR with chokidar.
 * New files are automatically pushed to the server.
 * Deleted files are removed from the registry.
 */
function startWatcher() {
  const watcher = chokidar.watch(FILES_DIR, {
    persistent:        true,
    ignoreInitial:     true,   // initial scan is handled by scanDirectory()
    awaitWriteFinish:  { stabilityThreshold: 1000, pollInterval: 200 },
    ignored:           /(^|[/\\])\../,   // ignore dotfiles
  });

  watcher.on('add', (absolutePath) => {
    const entry = registerFile(absolutePath);
    if (!entry) return;

    console.log(`[watcher] New file: ${entry.relPath} (${entry.size} bytes)`);

    if (ws?.readyState === WebSocket.OPEN) {
      // Announce updated file list
      send({ type: 'file_list_update', clientId: CLIENT_ID, files: fileList() });
      // Auto-push the new file immediately
      autoPush(entry);
    } else {
      // Client is reconnecting — queue for push once connected
      pendingPush.add(absolutePath);
    }
  });

  watcher.on('unlink', (absolutePath) => {
    unregisterFile(absolutePath);
    pendingPush.delete(absolutePath);
    if (ws?.readyState === WebSocket.OPEN) {
      send({ type: 'file_list_update', clientId: CLIENT_ID, files: fileList() });
    }
  });

  watcher.on('error', (err) => console.error('[watcher] Error:', err.message));
}

/**
 * Sends a push_file request to the server for a newly detected file.
 *
 * @param {FileEntry} entry
 */
function autoPush(entry) {
  console.log(`[push] Auto-pushing "${entry.relPath}" …`);
  send({
    type: 'push_file',
    clientId: CLIENT_ID,
    fileId:   entry.fileId,
    relPath:  entry.relPath,
    filename: entry.name,
    size:     entry.size,
  });
}

// ─── Connection management ────────────────────────────────────────────────────

function connect() {
  console.log(`[client] Connecting to ${SERVER_URL} as "${CLIENT_ID}" …`);
  ws = new WebSocket(SERVER_URL);

  ws.on('open', () => {
    console.log(`[client] Connected. Registering with ${fileRegistry.size} file(s) …`);
    send({
      type:     'register',
      clientId: CLIENT_ID,
      files:    fileList(),
    });

    // Flush any files that were detected while disconnected
    for (const absolutePath of pendingPush) {
      const fileId = makeFileId(absolutePath);
      const entry  = fileRegistry.get(fileId);
      if (entry) autoPush(entry);
    }
    pendingPush.clear();
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      console.warn('[client] Non-JSON message; ignoring.');
      return;
    }
    handleMessage(msg);
  });

  ws.on('close', () => {
    console.log(`[client] Disconnected. Reconnecting in ${RECONNECT_MS} ms …`);
    for (const [transferId, { abort }] of activeStreams) {
      console.log(`[client] Aborting stream ${transferId} (will resume)`);
      abort();
    }
    setTimeout(connect, RECONNECT_MS);
  });

  ws.on('error', (err) => {
    console.error('[client] WebSocket error:', err.message);
  });
}

// ─── Message handling ─────────────────────────────────────────────────────────

/**
 * @param {{ type: string, [key: string]: any }} msg
 */
function handleMessage(msg) {
  switch (msg.type) {
    // Push mode — server acknowledged our push_file and is ready to receive
    case 'start_push': {
      const entry = fileRegistry.get(msg.fileId);
      if (!entry) {
        console.error(`[client] start_push for unknown fileId: ${msg.fileId}`);
        return;
      }
      streamFile(msg.transferId, entry.absolutePath, entry.name, msg.resumeOffset ?? 0);
      break;
    }

    // Pull mode — server explicitly requests a file by its ID
    case 'request_file': {
      const entry = fileRegistry.get(msg.fileId);
      if (!entry) {
        console.error(`[client] request_file for unknown fileId: ${msg.fileId}`);
        return;
      }
      streamFile(msg.transferId, entry.absolutePath, entry.name, msg.resumeOffset ?? 0);
      break;
    }

    case 'ack':
      // Handled inside streamFile via per-chunk promise
      break;

    case 'transfer_complete':
      console.log(`\n[client] Server confirmed transfer ${msg.transferId} complete.`);
      activeStreams.delete(msg.transferId);
      break;

    default:
      console.warn(`[client] Unknown message type: ${msg.type}`);
  }
}

// ─── File streaming ───────────────────────────────────────────────────────────

/**
 * Reads a local file starting at `startOffset` and streams it to the server.
 * Awaits an ack per chunk (back-pressure).
 *
 * @param {string} transferId
 * @param {string} absolutePath
 * @param {string} displayName
 * @param {number} startOffset
 */
async function streamFile(transferId, absolutePath, displayName, startOffset) {
  let fileSize;
  try {
    fileSize = fs.statSync(absolutePath).size;
  } catch (err) {
    console.error(`[stream] Cannot access "${absolutePath}": ${err.message}`);
    return;
  }

  console.log(
    `\n[stream] Sending "${displayName}" (${(fileSize / 1_048_576).toFixed(2)} MiB)` +
      (startOffset > 0 ? ` — resuming from offset ${startOffset}` : '')
  );

  const fileStream = fs.createReadStream(absolutePath, {
    start: startOffset,
    highWaterMark: CHUNK_SIZE,
  });

  let aborted = false;
  activeStreams.set(transferId, {
    abort: () => { aborted = true; fileStream.destroy(); },
  });

  let offset = startOffset;

  try {
    for await (const chunk of fileStream) {
      if (aborted) {
        console.log(`\n[stream] Transfer ${transferId} aborted (connection lost).`);
        return;
      }
      await sendChunk(transferId, offset, chunk);
      offset += chunk.length;

      if (CHUNK_DELAY_MS > 0) await sleep(CHUNK_DELAY_MS);

      const pct = ((offset / fileSize) * 100).toFixed(1);
      process.stdout.write(`\r[stream] Progress: ${pct}%  (${offset} / ${fileSize} bytes)`);
    }
  } catch (err) {
    if (!aborted) console.error(`\n[stream] Read error for ${transferId}:`, err.message);
    return;
  }

  console.log(`\n[stream] All bytes sent for ${transferId}. Notifying server …`);
  send({ type: 'complete', transferId, totalBytes: offset });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Sends one chunk and waits for the server's ack.
 *
 * @param {string} transferId
 * @param {number} offset
 * @param {Buffer} chunk
 * @returns {Promise<void>}
 */
function sendChunk(transferId, offset, chunk) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      type: 'chunk',
      transferId,
      offset,
      data: chunk.toString('base64'),
      size: chunk.length,
    });

    ws.send(payload, (err) => {
      if (err) return reject(err);
      const onAck = (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === 'ack' && msg.transferId === transferId) {
          ws.off('message', onAck);
          resolve();
        }
      };
      ws.on('message', onAck);
    });
  });
}

/**
 * Safely sends a JSON message.
 *
 * @param {object} payload
 */
function send(payload) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
scanDirectory();
startWatcher();
connect();

