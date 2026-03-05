/**
 * @file server.js
 * WebSocket + REST server — Express + ws.
 *
 * WebSocket protocol (JSON messages):
 *
 *   Server → Client
 *   ─────────────────────────────────────────────────────────────────────
 *   { type: "request_file", transferId, fileId, resumeOffset }
 *       Pull mode — ask the client to stream a specific file by its ID.
 *
 *   { type: "start_push", transferId, fileId, resumeOffset }
 *       Push mode — acknowledge a client's push_file request and
 *       tell it to begin (or resume) streaming.
 *
 *   { type: "ack", transferId, bytesReceived }
 *       Acknowledge each received chunk.
 *
 *   { type: "transfer_complete", transferId }
 *       Confirm the server has finished writing the file.
 *
 *   Client → Server
 *   ─────────────────────────────────────────────────────────────────────
 *   { type: "register", clientId, files: [{ fileId, name, relPath, size }] }
 *       Announce identity and initial file list on connect.
 *
 *   { type: "file_list_update", clientId, files: [...] }
 *       Update the server whenever new files are detected.
 *
 *   { type: "push_file", clientId, fileId, relPath, filename, size }
 *       Push mode — client detected a new file and wants to auto-stream it.
 *
 *   { type: "chunk", transferId, offset, data (base64), size }
 *       One chunk of the file.
 *
 *   { type: "complete", transferId, totalBytes }
 *       Signal that the entire file has been sent.
 *
 * REST API:
 *   POST /download              { clientId, fileId }
 *   GET  /transfer/:id
 *   GET  /transfers
 *   GET  /clients
 *   GET  /client/:clientId/files
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  createTransfer,
  getTransfer,
  getTransfersForClient,
  listTransfers,
  writeChunk,
  pauseTransfer,
  resumeTransfer,
  completeTransfer,
  findPausedTransfer,
} from './transferManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || './downloads';
const PORT = parseInt(process.env.PORT ?? '3000', 10);

// ─── Express + static dashboard ───────────────────────────────────────────────

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// Always serve the dashboard fresh — prevents the browser from showing a
// stale cached page after a server restart or code change.
app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

const httpServer = http.createServer(app);
const wss = new WebSocketServer({ server: httpServer });

/**
 * Connected on-premise clients.
 * @type {Map<string, WebSocket>} clientId → socket
 */
const connectedClients = new Map();

/**
 * Per-client file registry — kept in sync via register / file_list_update messages.
 * @type {Map<string, { fileId: string, name: string, relPath: string, size: number }[]>}
 */
const clientFiles = new Map();

/**
 * Browser dashboard connections.
 * @type {Set<WebSocket>}
 */
const dashboardSockets = new Set();

// ─── WebSocket handling ───────────────────────────────────────────────────────

wss.on('connection', (ws) => {
  /** @type {string | null} */
  let clientId = null;

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      console.warn('[ws] Non-JSON message; ignoring.');
      return;
    }

    switch (msg.type) {
      case 'dashboard':
        dashboardSockets.add(ws);
        console.log('[ws] Dashboard connected');
        _send(ws, {
          type: 'init',
          clients: _clientsSummary(),
          clientFiles: Object.fromEntries(clientFiles),
          transfers: listTransfers(),
        });
        break;

      case 'register':
        clientId = msg.clientId;
        connectedClients.set(clientId, ws);
        if (Array.isArray(msg.files)) clientFiles.set(clientId, msg.files);
        console.log(`[ws] Client registered: ${clientId} (${(msg.files ?? []).length} file(s))`);
        _resumePausedTransfers(clientId, ws);
        _broadcastToDashboards({ type: 'client_list',  clients: _clientsSummary() });
        _broadcastToDashboards({ type: 'client_files', clientId, files: clientFiles.get(clientId) ?? [] });
        break;

      case 'file_list_update':
        if (msg.clientId && Array.isArray(msg.files)) {
          clientFiles.set(msg.clientId, msg.files);
          console.log(`[ws] File list updated for ${msg.clientId}: ${msg.files.length} file(s)`);
          _broadcastToDashboards({ type: 'client_files', clientId: msg.clientId, files: msg.files });
        }
        break;

      case 'push_file':
        await _handlePushFile(ws, msg);
        break;

      case 'chunk':
        await _handleChunk(ws, msg);
        break;

      case 'complete':
        await _handleComplete(ws, msg);
        break;

      default:
        console.warn(`[ws] Unknown message type: ${msg.type}`);
    }
  });

  ws.on('close', () => {
    dashboardSockets.delete(ws);
    if (!clientId) return;
    connectedClients.delete(clientId);
    console.log(`[ws] Client disconnected: ${clientId}`);
    _pauseInProgressTransfers(clientId);
    _broadcastToDashboards({ type: 'client_list',  clients: _clientsSummary() });
    _broadcastToDashboards({ type: 'client_files', clientId, files: [] });
  });

  ws.on('error', (err) => {
    console.error(`[ws] Socket error (client: ${clientId ?? 'unknown'}):`, err.message);
  });
});

// ─── WebSocket message handlers ───────────────────────────────────────────────

/**
 * Handles a client-initiated push: creates the transfer and tells the client
 * to start (or resume) streaming.
 *
 * @param {WebSocket} ws
 * @param {{ clientId: string, fileId: string, relPath: string, filename: string, size: number }} msg
 */
async function _handlePushFile(ws, msg) {
  const { clientId: pushClientId, fileId, relPath, filename } = msg;
  const destPath = path.join(DOWNLOAD_DIR, pushClientId, relPath);

  // Resume if we have a paused transfer for this file, otherwise start fresh
  let transfer = findPausedTransfer(pushClientId, fileId);
  if (transfer) {
    resumeTransfer(transfer.transferId);
    console.log(`[push] Resuming transfer ${transfer.transferId} for ${pushClientId}/${relPath}`);
  } else {
    transfer = createTransfer(pushClientId, fileId, relPath, filename, destPath, msg.size ?? 0);
    console.log(`[push] New transfer ${transfer.transferId} — ${pushClientId}/${relPath}`);
  }

  _send(ws, {
    type: 'start_push',
    transferId: transfer.transferId,
    fileId,
    resumeOffset: transfer.bytesReceived,
  });

  _broadcastToDashboards({ type: 'transfer_progress', transfer: _transferSummary(transfer.transferId) });
}

/**
 * Processes an incoming file chunk and sends an ack.
 *
 * @param {WebSocket} ws
 * @param {{ transferId: string, offset: number, data: string }} msg
 */
async function _handleChunk(ws, msg) {
  const { transferId, offset, data } = msg;
  const transfer = getTransfer(transferId);
  if (!transfer) {
    console.warn(`[chunk] Unknown transferId: ${transferId}`);
    return;
  }

  try {
    const chunk = Buffer.from(data, 'base64');
    const bytesReceived = await writeChunk(transferId, offset, chunk);
    _send(ws, { type: 'ack', transferId, bytesReceived });
    _broadcastToDashboards({ type: 'transfer_progress', transfer: _transferSummary(transferId) });
  } catch (err) {
    console.error(`[chunk] Write error for ${transferId}:`, err.message);
  }
}

/**
 * Finalises a transfer when the client signals completion.
 *
 * @param {WebSocket} ws
 * @param {{ transferId: string, totalBytes: number }} msg
 */
async function _handleComplete(ws, msg) {
  const { transferId, totalBytes } = msg;
  try {
    await completeTransfer(transferId);
    console.log(`[transfer] Complete: ${transferId} — ${totalBytes} bytes`);
    _send(ws, { type: 'transfer_complete', transferId });
    _broadcastToDashboards({ type: 'transfer_progress', transfer: _transferSummary(transferId) });
  } catch (err) {
    console.error(`[transfer] Error completing ${transferId}:`, err.message);
  }
}

/**
 * Re-requests any paused transfers for a reconnecting client.
 *
 * @param {string}    clientId
 * @param {WebSocket} ws
 */
function _resumePausedTransfers(clientId, ws) {
  const paused = getTransfersForClient(clientId).filter(
    (t) => t.status === 'paused' && !t.manualPause,  // skip user-triggered pauses
  );
  for (const transfer of paused) {
    resumeTransfer(transfer.transferId);
    console.log(`[transfer] Resuming ${transfer.transferId} at offset ${transfer.bytesReceived}`);
    _send(ws, {
      type: 'request_file',
      transferId: transfer.transferId,
      fileId: transfer.fileId,
      resumeOffset: transfer.bytesReceived,
    });
  }
}

/**
 * Marks all in-progress transfers for a disconnected client as paused.
 *
 * @param {string} clientId
 */
function _pauseInProgressTransfers(clientId) {
  const active = getTransfersForClient(clientId).filter((t) => t.status === 'in_progress');
  for (const transfer of active) {
    pauseTransfer(transfer.transferId);
    console.log(`[transfer] Paused ${transfer.transferId} (client disconnected)`);
  }
}

// ─── REST API ─────────────────────────────────────────────────────────────────

/**
 * POST /download
 * Body: { clientId: string, fileId: string }
 *
 * Pull mode — server instructs the client to stream a specific file.
 */
app.post('/download', (req, res) => {
  const { clientId, fileId } = req.body;

  if (!clientId) return res.status(400).json({ error: '`clientId` is required' });
  if (!fileId)   return res.status(400).json({ error: '`fileId` is required' });

  const ws = connectedClients.get(clientId);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return res.status(404).json({ error: `Client "${clientId}" is not connected` });
  }

  const files = clientFiles.get(clientId) ?? [];
  const fileEntry = files.find((f) => f.fileId === fileId);
  if (!fileEntry) {
    return res.status(404).json({ error: `File "${fileId}" not in client registry` });
  }

  const destPath = path.join(DOWNLOAD_DIR, clientId, fileEntry.relPath);

  let transfer = findPausedTransfer(clientId, fileId);
  if (transfer) {
    resumeTransfer(transfer.transferId);
    console.log(`[api] Resuming transfer ${transfer.transferId} at offset ${transfer.bytesReceived}`);
  } else {
    transfer = createTransfer(clientId, fileId, fileEntry.relPath, fileEntry.name, destPath, fileEntry.size ?? 0);
    console.log(`[api] Download initiated — ${transfer.transferId}, client: ${clientId}, file: ${fileEntry.relPath}`);
  }

  _send(ws, {
    type: 'request_file',
    transferId: transfer.transferId,
    fileId,
    resumeOffset: transfer.bytesReceived,
  });

  return res.status(202).json({ transferId: transfer.transferId, message: 'Download initiated' });
});

/**
 * POST /pause/:transferId
 * Pause an in-progress transfer (demo: shows resume-on-continue).
 */
app.post('/pause/:transferId', (req, res) => {
  const transfer = getTransfer(req.params.transferId);
  if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
  if (transfer.status !== 'in_progress') {
    return res.status(409).json({ error: `Transfer is ${transfer.status}, cannot pause` });
  }
  pauseTransfer(req.params.transferId, true);   // manual=true → won't auto-resume on reconnect
  // Disconnect the client so the stream stops; it will reconnect but NOT auto-resume
  const clientWs = connectedClients.get(transfer.clientId);
  if (clientWs) clientWs.terminate();
  _broadcastToDashboards({ type: 'transfer_progress', transfer: _transferSummary(req.params.transferId) });
  console.log(`[api] Paused ${req.params.transferId} (manual)`);
  return res.json({ transferId: req.params.transferId, status: 'paused' });
});

/**
 * POST /resume/:transferId
 * Resume a paused transfer — re-requests the file from the client.
 */
app.post('/resume/:transferId', (req, res) => {
  const transfer = getTransfer(req.params.transferId);
  if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
  if (transfer.status !== 'paused') {
    return res.status(409).json({ error: `Transfer is ${transfer.status}, not paused` });
  }
  const ws = connectedClients.get(transfer.clientId);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return res.status(404).json({ error: `Client "${transfer.clientId}" is not connected` });
  }
  resumeTransfer(req.params.transferId);
  _send(ws, {
    type: 'request_file',
    transferId: transfer.transferId,
    fileId: transfer.fileId,
    resumeOffset: transfer.bytesReceived,
  });
  _broadcastToDashboards({ type: 'transfer_progress', transfer: _transferSummary(req.params.transferId) });
  console.log(`[api] Resumed ${req.params.transferId} at offset ${transfer.bytesReceived}`);
  return res.json({ transferId: req.params.transferId, status: 'in_progress' });
});

/**
 * GET /serve-file/:transferId
 * Streams the already-downloaded file back to the browser as a file download.
 */
app.get('/serve-file/:transferId', (req, res) => {
  const transfer = getTransfer(req.params.transferId);
  if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
  if (transfer.status !== 'complete') {
    return res.status(409).json({ error: `Transfer is ${transfer.status}, not yet complete` });
  }
  if (!fs.existsSync(transfer.destPath)) {
    return res.status(404).json({ error: 'File not found on server' });
  }
  res.download(transfer.destPath, transfer.filename);
});

/**
 * GET /transfer/:transferId
 */
app.get('/transfer/:transferId', (req, res) => {
  const transfer = getTransfer(req.params.transferId);
  if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
  return res.json(_transferSummary(req.params.transferId));
});

/**
 * GET /transfers
 */
app.get('/transfers', (_req, res) => res.json(listTransfers()));

/**
 * GET /clients
 */
app.get('/clients', (_req, res) => res.json({ clients: _clientsSummary() }));

/**
 * GET /client/:clientId/files
 */
app.get('/client/:clientId/files', (req, res) => {
  const { clientId } = req.params;
  const files = clientFiles.get(clientId);
  if (files === undefined) return res.status(404).json({ error: `Client "${clientId}" not found` });
  return res.json({ clientId, files });
});

// ─── Start ────────────────────────────────────────────────────────────────────

httpServer.listen(PORT, () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
  console.log(`WebSocket endpoint:  ws://0.0.0.0:${PORT}`);
  console.log(`Dashboard:           http://0.0.0.0:${PORT}/`);
  console.log(`Downloads dir:       ${DOWNLOAD_DIR}`);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Broadcasts a JSON message to every connected dashboard browser.
 *
 * @param {object} payload
 */
function _broadcastToDashboards(payload) {
  const msg = JSON.stringify(payload);
  for (const dws of dashboardSockets) {
    if (dws.readyState === WebSocket.OPEN) dws.send(msg);
  }
}

/**
 * Serialisable summary of one transfer.
 *
 * @param {string} transferId
 * @returns {object}
 */
function _transferSummary(transferId) {
  const t = getTransfer(transferId);
  if (!t) return { transferId, status: 'unknown' };
  return {
    transferId:    t.transferId,
    clientId:      t.clientId,
    fileId:        t.fileId,
    relPath:       t.relPath,
    filename:      t.filename,
    fileSize:      t.fileSize,
    bytesReceived: t.bytesReceived,
    chunkCount:    t.chunkCount,
    status:        t.status,
    createdAt:     t.createdAt,
    updatedAt:     t.updatedAt,
    completedAt:   t.completedAt,
  };
}

/**
 * Summary list of connected on-premise clients.
 *
 * @returns {{ clientId: string, fileCount: number }[]}
 */
function _clientsSummary() {
  return [...connectedClients.keys()].map((id) => ({
    clientId:  id,
    fileCount: (clientFiles.get(id) ?? []).length,
  }));
}

/**
 * Safely sends a JSON message over a WebSocket.
 *
 * @param {WebSocket} ws
 * @param {object}    payload
 */
function _send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}
