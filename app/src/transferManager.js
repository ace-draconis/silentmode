/**
 * @file transferManager.js
 * Manages in-progress, paused, and completed file transfer state.
 *
 * Each transfer is keyed by a UUID `transferId`.  The `fileId` is a stable
 * hash assigned by the client to a specific file — it never changes and
 * allows the server to resume or de-duplicate transfers correctly.
 *
 * `relPath` preserves the client's directory structure so the server can
 * save files organised by client / year / month.
 */

import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || './downloads';
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

/**
 * @typedef {'in_progress' | 'paused' | 'complete' | 'error'} TransferStatus
 *
 * @typedef {Object} Transfer
 * @property {string}         transferId
 * @property {string}         clientId
 * @property {string}         fileId        - stable hash assigned by client
 * @property {string}         relPath       - relative path on client (e.g. 2026/03/sales.csv)
 * @property {string}         filename      - basename of the file
 * @property {number}         fileSize      - total file size in bytes (0 if unknown)
 * @property {number}         bytesReceived - bytes written to disk so far
 * @property {number}         chunkCount    - number of chunks received
 * @property {fs.WriteStream} fileStream
 * @property {string}         destPath      - absolute path where file is saved on server
 * @property {TransferStatus} status
 * @property {boolean}        manualPause   - true when paused by the user via the API (not by disconnect)
 * @property {Date}           createdAt
 * @property {Date}           updatedAt
 * @property {Date|null}      completedAt
 */

/** @type {Map<string, Transfer>} */
const transfers = new Map();

/**
 * Creates a new transfer record and opens a write stream.
 * The caller is responsible for computing `destPath` — this lets the server
 * organise downloads by client / year / month.
 *
 * If a partial file already exists at `destPath`, the stream is opened in
 * append mode and `bytesReceived` is seeded from the existing file size.
 *
 * @param {string} clientId
 * @param {string} fileId    - stable file identifier from client
 * @param {string} relPath   - relative path (e.g. "2026/03/sales-2026-03-04.csv")
 * @param {string} filename  - basename
 * @param {string} destPath  - absolute destination path on the server
 * @param {number} [fileSize=0] - total file size in bytes
 * @returns {Transfer}
 */
export function createTransfer(clientId, fileId, relPath, filename, destPath, fileSize = 0) {
  const transferId = randomUUID();
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const transfer = _openTransfer(transferId, clientId, fileId, relPath, filename, destPath, fileSize);
  transfers.set(transferId, transfer);
  return transfer;
}

/**
 * Finds the most recently paused transfer for a specific client + file.
 * Used to resume an interrupted download without creating a duplicate.
 *
 * @param {string} clientId
 * @param {string} fileId
 * @returns {Transfer | undefined}
 */
export function findPausedTransfer(clientId, fileId) {
  return [...transfers.values()]
    .filter((t) => t.clientId === clientId && t.fileId === fileId && t.status === 'paused')
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))[0];
}

/**
 * Retrieves a transfer record by ID.
 *
 * @param {string} transferId
 * @returns {Transfer | undefined}
 */
export function getTransfer(transferId) {
  return transfers.get(transferId);
}

/**
 * Returns all transfers associated with a given client.
 *
 * @param {string} clientId
 * @returns {Transfer[]}
 */
export function getTransfersForClient(clientId) {
  return [...transfers.values()].filter((t) => t.clientId === clientId);
}

/**
 * Returns a summary (without the write stream) for all tracked transfers.
 *
 * @returns {object[]}
 */
export function listTransfers() {
  return [...transfers.values()].map(summarise);
}

/**
 * Appends a chunk of data to the transfer's destination file.
 * Duplicate or out-of-order chunks are silently ignored.
 *
 * @param {string}  transferId
 * @param {number}  offset    - byte offset the chunk starts at
 * @param {Buffer}  chunk
 * @returns {Promise<number>} total bytes received after this write
 */
export function writeChunk(transferId, offset, chunk) {
  return new Promise((resolve, reject) => {
    const transfer = transfers.get(transferId);
    if (!transfer) return reject(new Error(`Unknown transferId: ${transferId}`));

    if (offset !== transfer.bytesReceived) {
      return resolve(transfer.bytesReceived);
    }

    transfer.fileStream.write(chunk, (err) => {
      if (err) return reject(err);
      transfer.bytesReceived += chunk.length;
      transfer.chunkCount   += 1;
      transfer.updatedAt = new Date();
      resolve(transfer.bytesReceived);
    });
  });
}

/**
 * Marks a transfer as paused.
 *
 * @param {string}  transferId
 * @param {boolean} [manual=false] - true when triggered by the user via the API;
 *                                   false when triggered by a client disconnect.
 *                                   Manual pauses are NOT auto-resumed on reconnect.
 */
export function pauseTransfer(transferId, manual = false) {
  const transfer = transfers.get(transferId);
  if (transfer && transfer.status === 'in_progress') {
    transfer.status      = 'paused';
    transfer.manualPause = manual;
    transfer.updatedAt   = new Date();
  }
}

/**
 * Marks a transfer as in_progress again (e.g. user clicked Continue).
 *
 * @param {string} transferId
 */
export function resumeTransfer(transferId) {
  const transfer = transfers.get(transferId);
  if (transfer && transfer.status === 'paused') {
    transfer.status      = 'in_progress';
    transfer.manualPause = false;
    transfer.updatedAt   = new Date();
  }
}

/**
 * Closes the write stream and marks the transfer as complete.
 *
 * @param {string} transferId
 * @returns {Promise<void>}
 */
export function completeTransfer(transferId) {
  return new Promise((resolve, reject) => {
    const transfer = transfers.get(transferId);
    if (!transfer) return resolve();

    transfer.fileStream.end((err) => {
      if (err) return reject(err);
      transfer.status      = 'complete';
      transfer.completedAt = new Date();
      transfer.updatedAt   = new Date();
      resolve();
    });
  });
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Opens (or re-opens in append mode) a write stream, seeding bytesReceived
 * from any existing partial file.
 *
 * @param {string} transferId
 * @param {string} clientId
 * @param {string} fileId
 * @param {string} relPath
 * @param {string} filename
 * @param {string} destPath
 * @returns {Transfer}
 */
function _openTransfer(transferId, clientId, fileId, relPath, filename, destPath, fileSize = 0) {
  let bytesReceived = 0;
  if (fs.existsSync(destPath)) {
    bytesReceived = fs.statSync(destPath).size;
  }

  const fileStream = fs.createWriteStream(destPath, { flags: 'a' });

  return {
    transferId,
    clientId,
    fileId,
    relPath,
    filename,
    fileSize,
    bytesReceived,
    chunkCount:  0,
    fileStream,
    destPath,
    status:      'in_progress',
    manualPause: false,
    createdAt:   new Date(),
    updatedAt:   new Date(),
    completedAt: null,
  };
}

/**
 * Returns a plain-object summary of a transfer (write stream omitted).
 *
 * @param {Transfer} t
 * @returns {object}
 */
function summarise(t) {
  return {
    transferId:    t.transferId,
    clientId:      t.clientId,
    fileId:        t.fileId,
    relPath:       t.relPath,
    filename:      t.filename,
    fileSize:      t.fileSize,
    bytesReceived: t.bytesReceived,
    chunkCount:    t.chunkCount,
    destPath:      t.destPath,
    status:        t.status,
    manualPause:   t.manualPause,
    createdAt:     t.createdAt,
    updatedAt:     t.updatedAt,
    completedAt:   t.completedAt,
  };
}
