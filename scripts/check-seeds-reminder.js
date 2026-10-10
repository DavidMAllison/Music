#!/usr/bin/env node
// Weekly seed-reminder check. Run every Friday (before Sunday's playlist build, per
// README task 10). If no seeds have been added this week, queues a text reminder via
// Keanu's (the sms-assistant project's) outbox spool -- a decoupled hand-off, not a
// direct integration: this script only writes a JSON file into a shared spool
// directory that Keanu's own poll loop already drains, using the same schema and
// create-exclusive write pattern as Keanu's own `tools.queue_outbox` (see
// /Users/Shared/sms-assistant/tools.py). No files in that project are touched.
//
// Usage: node scripts/check-seeds-reminder.js

const fs = require("fs");
const path = require("path");

const DEV_VARS_PATH = path.join(__dirname, "..", ".dev.vars");

function loadDevVars() {
  const vars = {};
  for (const line of fs.readFileSync(DEV_VARS_PATH, "utf8").split("\n")) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) vars[match[1]] = match[2];
  }
  return vars;
}

// Same spool contract as Keanu's tools.queue_outbox: one JSON file per message,
// create-exclusive so concurrent writers (from any project) can never collide or
// clobber each other.
function queueOutboxMessage(outboxDir, handle, text) {
  fs.mkdirSync(outboxDir, { recursive: true });
  const filePath = path.join(outboxDir, `${process.hrtime.bigint()}_${process.pid}.json`);
  const fd = fs.openSync(filePath, "wx", 0o666);
  fs.writeSync(fd, JSON.stringify({ handle, text }));
  fs.closeSync(fd);
  return filePath;
}

async function main() {
  const vars = loadDevVars();
  const { PAGES_API_BASE, ADMIN_KEY, KEANU_ADMIN_HANDLE, KEANU_OUTBOX_DIR } = vars;
  if (!PAGES_API_BASE || !ADMIN_KEY) {
    console.error("PAGES_API_BASE and ADMIN_KEY must be set in .dev.vars.");
    process.exit(1);
  }
  if (!KEANU_ADMIN_HANDLE || !KEANU_OUTBOX_DIR) {
    console.error("KEANU_ADMIN_HANDLE and KEANU_OUTBOX_DIR must be set in .dev.vars.");
    process.exit(1);
  }

  const res = await fetch(`${PAGES_API_BASE}/api/seeds`, {
    headers: { "x-admin-key": ADMIN_KEY },
  });
  if (!res.ok) {
    console.error(`Failed to fetch seeds (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
  const { seeds } = await res.json();

  if (seeds && seeds.length > 0) {
    console.log(`${seeds.length} seed(s) already queued for this week's playlist -- no reminder needed.`);
    return;
  }

  const text =
    "No seeds picked yet for this week's Weekly Discovery playlist. " +
    "Add a few artists/tracks (Recent Plays, By Artist, or the Seed page) before Sunday, " +
    "or this week's playlist run won't have anything to build from.";
  const filePath = queueOutboxMessage(KEANU_OUTBOX_DIR, KEANU_ADMIN_HANDLE, text);
  console.log(`No seeds found. Queued reminder text to ${KEANU_ADMIN_HANDLE} at ${filePath}.`);
}

main().catch((err) => {
  console.error("check-seeds-reminder failed:", err.message);
  process.exit(1);
});
