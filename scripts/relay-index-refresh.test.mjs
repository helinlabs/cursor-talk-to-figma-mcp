// Drives a real relay with a stand-in plugin and counts which pages the index
// jobs actually ask it to read.
//
// The policy has its own test (index-refresh-policy.test.mjs); this one pins
// the wiring around it, because each of these was a way the old "read every
// page" cost could come back with the policy intact:
//   - the startup and daily triggers must run in their selective modes
//   - a selective job must not run the keyword harvest, which calls
//     loadAllPagesAsync and so loads every page of the file by itself
//   - change marks must survive a relay restart, now that a restart no longer
//     re-reads everything
//   - search still answers from the same index file, in the same shape
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const bun = process.env.BUN || "bun";
if (spawnSync(bun, ["--version"]).status !== 0) {
  process.stdout.write("relay index refresh skipped (bun not found)\n");
  process.exit(0);
}

const PROTOCOL_VERSION = /PROTOCOL_VERSION\s*=\s*"([^"]+)"/.exec(
  readFileSync(new URL("../src/shared/version.ts", import.meta.url), "utf8")
)[1];

const DAY = 24 * 3600_000;
const home = mkdtempSync(join(tmpdir(), "relay-index-refresh-"));
const indexDir = join(home, ".talk-to-figma", "index");
mkdirSync(indexDir, { recursive: true });
const indexFile = join(indexDir, "project-Doc.json");
const entry = (id, name) => ({ id, name, type: "FRAME", characters: null, path: "p" });
const seeded = (pageId, ageDays, marker) => ({
  pageId, pageName: `page ${pageId}`, builtAt: Date.now() - ageDays * DAY, nodeCount: 1, entries: [entry(`${pageId}:1`, marker)],
});
// fresh: read yesterday. old: 30 days. gone: deleted from the file since.
// "old" is held twice, as index files have been found to hold pages.
writeFileSync(indexFile, JSON.stringify({
  projectKey: "Doc", projectName: "Doc", builtAt: Date.now() - DAY, updatedAt: Date.now() - DAY, pageCount: 4, nodeCount: 4,
  pages: [seeded("fresh", 1, "seed-fresh"), seeded("old", 60, "seed-old-dup"), seeded("old", 30, "seed-old"), seeded("gone", 1, "seed-gone")],
}));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let port = 0;
let relay = null;
let output = "";
// Ask the OS for a port nobody holds. A random number in a fixed range lands
// on a busy port often enough to fail CI (it did, on the first run).
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
}
async function startRelay() {
  port = await freePort();
  relay = spawn(bun, ["run", join(process.cwd(), "src/socket.ts")], {
    cwd: home,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, PORT: String(port), RELAY_INDEX_STALE_MAX_AGE_DAYS: "7", RELAY_INDEX_STALE_NODE_BUDGET: "100" },
  });
  relay.stdout.on("data", (chunk) => { output += chunk.toString(); });
  relay.stderr.on("data", (chunk) => { output += chunk.toString(); });
}
const base = () => `http://127.0.0.1:${port}`;
async function waitUntil(check, what, ms = 15000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const status = async () => (await fetch(`${base()}/index/status`)).json();
async function runJob(query) {
  const before = (await status()).lastCompletedAt;
  const response = await fetch(`${base()}/index/rebuild${query}`, { method: "POST" });
  assert.equal(response.status, 202, await response.text());
  return waitUntil(async () => {
    const s = await status();
    return s.state === "idle" && s.lastCompletedAt !== before ? s : null;
  }, `index job ${query}`);
}

// The stand-in plugin: three pages, answers the indexer's commands and records them.
const calls = [];
let plugin = null;
let watchSupported = false;
const livePages = ["fresh", "old", "added"];
async function connectPlugin() {
  plugin = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { plugin.once("open", resolve); plugin.once("error", reject); });
  plugin.on("message", (raw) => {
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }
    if (data.type === "ping") return plugin.send(JSON.stringify({ type: "pong" }));
    const message = data.message;
    if (!message?.command) return;
    calls.push(message.command === "dump_page_index" ? `dump:${message.params.pageId}` : message.command);
    let result = {};
    if (message.command === "list_pages") result = { currentPageId: "fresh", pages: livePages.map((id) => ({ id, name: `page ${id}` })) };
    if (message.command === "dump_page_index") {
      const id = message.params.pageId;
      result = { pageId: id, pageName: `page ${id}`, nodeCount: 1, builtAt: Date.now(), entries: [entry(`${id}:1`, `live-${id}`)] };
    }
    if (message.command === "get_search_cache_status") result = { currentPageId: "fresh", watchSupported, pages: [] };
    if (message.command === "harvest_keyword_annotations") result = { nodeCount: 0, nodes: [] };
    plugin.send(JSON.stringify({ id: message.id, type: "message", channel: "chan", message: { id: message.id, result } }));
  });
  plugin.send(JSON.stringify({ type: "hello", role: "figma", requesterId: "fake", protocolVersion: PROTOCOL_VERSION, deviceName: "fake", platform: "fake", capabilities: [] }));
  plugin.send(JSON.stringify({ type: "join", channel: "chan" }));
  await sleep(300);
  plugin.send(JSON.stringify({ type: "announce", channel: "chan", document: { documentName: "Doc" } }));
  const beat = setInterval(() => { if (plugin.readyState === 1) plugin.send(JSON.stringify({ type: "heartbeat", channel: "chan" })); }, 2000);
  plugin.once("close", () => clearInterval(beat));
  await waitUntil(async () => {
    const projects = (await (await fetch(`${base()}/projects`)).json()).projects;
    return projects.some((p) => p.projectKey === "Doc" && p.connectionCount > 0);
  }, "plugin to be listed");
}
const dumps = () => calls.filter((c) => c.startsWith("dump:")).map((c) => c.slice(5));
const diskPages = () => JSON.parse(readFileSync(indexFile, "utf8")).pages;
const markerOf = (pageId) => diskPages().filter((p) => p.pageId === pageId).map((p) => p.entries[0].name);

try {
  await startRelay();
  await waitUntil(async () => (await fetch(`${base()}/health`)).ok, "relay to start");
  await connectPlugin();

  // --- startup mode: only the page that has no slice ------------------------
  calls.length = 0;
  let s = await runJob("?mode=startup");
  assert.deepEqual(dumps(), ["added"], "startup must read the new page and nothing else");
  assert.ok(!calls.includes("harvest_keyword_annotations"), "a selective job must not run the all-pages harvest");
  assert.equal(s.mode, "startup");
  assert.equal(s.plan.counts.new, 1);
  assert.equal(s.plan.counts.recent, 1);
  assert.equal(s.plan.counts.deferred, 1, "the 30-day-old page waits for the daily job");
  assert.deepEqual(markerOf("fresh"), ["seed-fresh"], "an unread page keeps its slice");
  assert.deepEqual(markerOf("old"), ["seed-old"], "the older duplicate slice is dropped, the newer kept");
  assert.deepEqual(markerOf("gone"), [], "the slice of a deleted page is dropped");
  assert.deepEqual(markerOf("added"), ["live-added"]);

  // --- daily mode: the old unwatched page, within budget ---------------------
  calls.length = 0;
  s = await runJob("?mode=daily");
  assert.deepEqual(dumps(), ["old"], "daily must read the stale page and nothing else");
  assert.ok(!calls.includes("harvest_keyword_annotations"));
  assert.equal(s.plan.counts.stale, 1);
  assert.deepEqual(markerOf("old"), ["live-old"]);

  // Nothing left to do: a second daily run reads no page at all.
  calls.length = 0;
  s = await runJob("?mode=daily");
  assert.deepEqual(dumps(), []);
  assert.equal(s.totalPages, 0);

  // --- a change mark survives a relay restart -------------------------------
  plugin.send(JSON.stringify({ type: "page_dirty", channel: "chan", pageId: "fresh", pageName: "page fresh" }));
  await waitUntil(async () => (await status()).dirty.pendingPages === 1, "dirty mark");
  assert.ok(existsSync(join(indexDir, "dirty-pages.json")));
  plugin.close();
  relay.kill("SIGTERM");
  await new Promise((resolve) => relay.once("exit", resolve));
  await startRelay();
  await waitUntil(async () => (await fetch(`${base()}/health`)).ok, "relay to restart");
  assert.equal((await status()).dirty.pendingPages, 1, "the mark must be reloaded from disk");
  await connectPlugin();
  calls.length = 0;
  s = await runJob("?mode=startup");
  assert.deepEqual(dumps(), ["fresh"], "the marked page is read after the restart");
  assert.equal(s.plan.counts.dirty, 1);
  assert.equal((await status()).dirty.pendingPages, 0, "reading the page clears its mark");
  assert.deepEqual(markerOf("fresh"), ["live-fresh"]);

  // --- a manual rebuild still reads everything and reconciles keywords -------
  calls.length = 0;
  s = await runJob("");
  assert.deepEqual(dumps().sort(), [...livePages].sort());
  assert.ok(calls.includes("harvest_keyword_annotations"), "an every-page build runs the harvest");
  assert.equal(s.mode, "full");

  // --- the index file keeps the shape search reads ---------------------------
  const index = JSON.parse(readFileSync(indexFile, "utf8"));
  assert.equal(index.projectKey, "Doc");
  assert.equal(index.pageCount, 3);
  assert.equal(index.nodeCount, 3);
  for (const p of index.pages) {
    assert.deepEqual(Object.keys(p).sort(), ["builtAt", "entries", "nodeCount", "pageId", "pageName"]);
    assert.deepEqual(Object.keys(p.entries[0]).sort(), ["characters", "id", "name", "path", "type"]);
  }
  const summary = (await status()).diskIndexes.find((d) => d.projectKey === "Doc");
  assert.equal(summary.pageCount, 3);
  assert.equal(summary.pages, undefined, "per-page build times stay out of the status listing");

  process.stdout.write("relay index refresh (selective jobs, no harvest, dirty marks across restart) passed\n");
} catch (error) {
  process.stderr.write(output.slice(-4000) + "\n");
  throw error;
} finally {
  try { plugin?.close(); } catch {}
  relay?.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}
