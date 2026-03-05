#!/usr/bin/env node
/**
 * scripts/seed-files.js
 *
 * Generates a realistic sales-report folder structure inside DATA_DIR.
 * Written as CommonJS so it runs on any Node.js version (the base image is
 * Node 22, but the script may also be called from the host during development).
 *
 * Usage:
 *   node seed-files.js <DATA_DIR> <CLIENT_ID>
 *
 * Output structure:
 *   DATA_DIR/
 *     YYYY/
 *       MM/
 *         sales-YYYY-MM-DD.csv   (up to 7 consecutive daily files per month)
 *
 * Covers the previous 3 full calendar months plus the current month up to today.
 * Each client's data is seeded with a deterministic but unique store ID derived
 * from CLIENT_ID so the three demo clients have distinct report values.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const fs   = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
const [, , DATA_DIR = '/data', CLIENT_ID = 'client'] = process.argv;

if (!DATA_DIR) {
  console.error('Usage: seed-files.js <DATA_DIR> <CLIENT_ID>');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Zero-pad a number to width w. */
const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Format a Date as YYYY-MM-DD. */
const fmtDate = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Add `days` to a Date (returns a new Date). */
const addDays = (d, days) => {
  const r = new Date(d);
  r.setDate(r.getDate() + days);
  return r;
};

/**
 * Simple deterministic pseudo-random float in [min, max) seeded by a string.
 * Uses a linear-congruential approach so it needs an external counter.
 */
let _seed = [...CLIENT_ID].reduce((acc, c) => acc + c.charCodeAt(0), 0) || 42;
const rand = (min, max) => {
  _seed = (_seed * 1664525 + 1013904223) >>> 0;  // LCG step
  return min + ((_seed / 0xffffffff) * (max - min));
};
const randInt = (min, max) => Math.floor(rand(min, max + 1));

// ---------------------------------------------------------------------------
// Catalogue of items sold (same for all clients)
// ---------------------------------------------------------------------------
const ITEMS = [
  { name: 'Widget Alpha',   unitPrice: 9.99  },
  { name: 'Widget Beta',    unitPrice: 14.49 },
  { name: 'Gadget Pro',     unitPrice: 49.95 },
  { name: 'Gadget Lite',    unitPrice: 24.99 },
  { name: 'Part #A100',     unitPrice: 3.50  },
  { name: 'Part #B220',     unitPrice: 7.25  },
  { name: 'Accessory Pack', unitPrice: 19.99 },
  { name: 'Service Plan',   unitPrice: 99.00 },
];

/** Derive a store code from CLIENT_ID (e.g. "client-01" → "ST-01"). */
const storeCode = (() => {
  const m = CLIENT_ID.match(/(\d+)$/);
  return m ? `ST-${m[1]}` : `ST-${CLIENT_ID.slice(0, 4).toUpperCase()}`;
})();

// ---------------------------------------------------------------------------
// CSV generation for a single day
// ---------------------------------------------------------------------------

/**
 * Builds CSV content for a daily sales report.
 * @param {string} dateStr - ISO date string, e.g. "2026-03-04"
 * @returns {string} Full CSV text including header.
 */
const buildDayCsv = (dateStr) => {
  const rows = ['date,store_id,item,qty,unit_price,total'];
  const lineCount = randInt(8, 20);
  for (let i = 0; i < lineCount; i++) {
    const item = ITEMS[randInt(0, ITEMS.length - 1)];
    const qty = randInt(1, 15);
    const total = (qty * item.unitPrice).toFixed(2);
    rows.push(`${dateStr},${storeCode},"${item.name}",${qty},${item.unitPrice.toFixed(2)},${total}`);
  }
  return rows.join('\n') + '\n';
};

// ---------------------------------------------------------------------------
// Month enumeration
// ---------------------------------------------------------------------------

/**
 * Returns the ISO year and month for `monthsAgo` months before `refDate`.
 * @param {Date} refDate
 * @param {number} monthsAgo
 * @returns {{ year: number, month: number }}  month is 1-based
 */
const monthOffset = (refDate, monthsAgo) => {
  const d = new Date(refDate.getFullYear(), refDate.getMonth() - monthsAgo, 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
};

/**
 * Return the Monday of the representative week for the given year/month.
 * Uses the first full Mon–Sun week that fits inside the month; falls back to
 * the first Monday >= the 1st.
 * @param {number} year
 * @param {number} month  1-based
 * @returns {Date} Monday date
 */
const weekStartFor = (year, month) => {
  // Find the first Monday on or after the 1st
  const first = new Date(year, month - 1, 1);
  const dayOfWeek = first.getDay(); // 0=Sun … 6=Sat
  const daysUntilMon = dayOfWeek === 1 ? 0 : (8 - dayOfWeek) % 7;
  const monday = addDays(first, daysUntilMon);
  // If the full Mon–Sun week doesn't fit in the month, shift back to the 1st
  const sunday = addDays(monday, 6);
  if (sunday.getMonth() !== first.getMonth()) {
    // Just start from day 1 (may not be Monday but keeps dates in-month)
    return first;
  }
  return monday;
};

// ---------------------------------------------------------------------------
// Main seeding loop
// ---------------------------------------------------------------------------

const today = new Date();

/**
 * Seed one calendar month.
 * @param {number} year
 * @param {number} month  1-based
 * @param {Date}   [cutoff]  Do not generate files after this date (for current month).
 */
const seedMonth = (year, month, cutoff) => {
  const monthStr = pad(month);
  const dir = path.join(DATA_DIR, String(year), monthStr);
  fs.mkdirSync(dir, { recursive: true });

  const weekStart = weekStartFor(year, month);

  for (let d = 0; d < 7; d++) {
    const fileDate = addDays(weekStart, d);
    // Keep dates within the requested month
    if (fileDate.getMonth() + 1 !== month) continue;
    // Respect the cutoff (today) for the current month
    if (cutoff && fileDate > cutoff) continue;

    const dateStr = fmtDate(fileDate);
    const filename = `sales-${dateStr}.csv`;
    const filePath = path.join(dir, filename);

    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buildDayCsv(dateStr));
      console.log(`[seed] Created ${path.relative(DATA_DIR, filePath)}`);
    }
  }
};

// Seed the previous 3 full months
for (let ago = 3; ago >= 1; ago--) {
  const { year, month } = monthOffset(today, ago);
  seedMonth(year, month);
}

// Seed the current month up to today
seedMonth(today.getFullYear(), today.getMonth() + 1, today);

// ── Demo large file: one 100 MB binary archive per client ────────────────────
// Placed in YYYY/MM/ alongside the CSVs.  Used to demo big-file transfer + pause/resume.
const { year: lyear, month: lmonth } = monthOffset(today, 1);   // previous full month
const largeDir   = path.join(DATA_DIR, String(lyear), pad(lmonth));
const largePath  = path.join(largeDir, `data-archive-${lyear}-${pad(lmonth)}.bin`);
const LARGE_SIZE = 100 * 1024 * 1024; // 100 MiB

fs.mkdirSync(largeDir, { recursive: true });
if (!fs.existsSync(largePath)) {
  console.log(`[seed] Generating 100 MiB archive at ${path.relative(DATA_DIR, largePath)} …`);
  // Write in 1 MiB chunks to avoid allocating 100 MB at once
  const fd = fs.openSync(largePath, 'w');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  for (let i = 0; i < 100; i++) {
    // Fill with pseudo-random bytes so it can't be trivially compressed
    for (let j = 0; j < chunk.length; j++) chunk[j] = (i * 13 + j * 7) & 0xff;
    fs.writeSync(fd, chunk);
  }
  fs.closeSync(fd);
  console.log(`[seed] Created ${path.relative(DATA_DIR, largePath)} (100 MiB)`);
} else {
  console.log(`[seed] Reusing existing archive: ${path.relative(DATA_DIR, largePath)}`);
}

console.log(`[seed] Done — store ${storeCode} (${CLIENT_ID})`);
