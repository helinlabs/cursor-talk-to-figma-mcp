// The launcher asks the relay again before it reports connect_timeout.
//
// The run this replays: macmini_m1, 2026-12-23 08:22 KST, host load ~60. The
// action failed after 643s with six of twelve projects connect_timeout; four of
// them had connected 42-45s before the report was written and the other two
// 22-25s after it.
//
// Same arrangement as launcher-dead-renderer-policy.test.mjs: the pure block is
// compiled with a driver. Needs swiftc, i.e. macOS; on the Linux CI runner only
// the wiring is checked.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

const source = readFileSync(new URL('../skills/figma-product-mcp/scripts/figma_product_mcp.swift', import.meta.url), 'utf8');
const begin = source.indexOf('// >>> late-connect-policy');
const end = source.indexOf('// <<< late-connect-policy');
assert.ok(begin >= 0 && end > begin, 'late-connect-policy markers missing from the launcher');
const block = source.slice(begin, end);

// Wiring: re-ask after every project had its turn, before the verdict is final.
const main = source.slice(source.indexOf('\ndo {'));
const passAt = main.indexOf('if !lateProjects().isEmpty {');
const verdictAt = main.indexOf('let ok = results.allSatisfy');
assert.ok(passAt > main.indexOf('let outcome = activatePlugin('), 'the late pass comes after the per-project loop');
assert.ok(passAt < verdictAt, 'the late pass comes before ok is decided');
const pass = main.slice(passAt, verdictAt);
const recheckAt = pass.indexOf('acceptLateConnections()');
assert.ok(recheckAt > 0 && recheckAt < pass.indexOf('activatePlugin('), 'the relay is asked before any plugin is run again');
assert.equal(pass.split('activatePlugin(').length - 1, 1, 'one retry, no loop of retries');
assert.match(pass, /where mayRetryPlugin\(/, 'the retry is bounded by the run deadline');
const documentAt = pass.indexOf('hasDocumentForRetry(');
assert.ok(documentAt > 0 && documentAt < pass.indexOf('activatePlugin('), 'a window without a document gets no plugin run');
const accept = main.slice(main.indexOf('func acceptLateConnections()'), passAt);
assert.match(accept, /guard let fresh = fetchRelaySnapshot/, 'no relay answer leaves the verdict alone');
assert.match(accept, /case \.current/, 'only a plugin on the relay\'s own version counts');
assert.match(accept, /record\(\.connected/, 'a late connection goes through the same wrong-document check');

const swiftc = spawnSync('xcrun', ['--find', 'swiftc'], {encoding: 'utf8'});
if (process.platform !== 'darwin' || swiftc.status !== 0) {
  console.log('launcher late connect policy: wiring ok; decision table skipped (needs swiftc on macOS)');
  process.exit(0);
}

const driver = String.raw`
import Foundation
${block}
var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL: \(what)") } }

check(isLateConnectCandidate(status: "plugin_failed", step: "connect_timeout"), "a connect timeout is asked about again")
check(!isLateConnectCandidate(status: "connected", step: nil), "a connected project is left alone")
check(!isLateConnectCandidate(status: "plugin_failed", step: "wrong_document"), "a wrong document is not a late connect")
// 12-26 and 12-27: windows still loading while Figma started were reported crashed.
check(isLateConnectCandidate(status: "plugin_failed", step: "renderer_crashed"), "a window reported crashed is looked at again")
check(hasDocumentForRetry(step: "renderer_crashed", rendererUp: true), "its document appeared: the plugin is run")
check(!hasDocumentForRetry(step: "renderer_crashed", rendererUp: false), "still no document: the crash verdict stands")
check(hasDocumentForRetry(step: "connect_timeout", rendererUp: false), "a connect timeout is retried as before")
check(!isLateConnectCandidate(status: "link_down", step: "busy"), "a held link-down tab is not touched")

check(lateConnectGrace(elapsed: 28) == 20, "normal run: full grace")
check(lateConnectGrace(elapsed: 643) == 20, "12-23 run: full grace")
check(mayRetryPlugin(elapsed: 663), "12-23 run: stragglers are retried")
check(lateConnectGrace(elapsed: 740) == 10, "grace is cut at the deadline")
check(lateConnectGrace(elapsed: 859) == 0, "past the deadline: no waiting")
check(!mayRetryPlugin(elapsed: 859), "past the deadline: no retry, the report must get out")
check(lateConnectDeadline + 120 < 900, "a retry started at the deadline still fits the broker's 900s")

if failures > 0 { exit(1) }
print("launcher late connect policy: ok")
`;

const dir = mkdtempSync(join(tmpdir(), 'launcher-late-connect-'));
try {
  writeFileSync(join(dir, 'main.swift'), driver);
  const build = spawnSync('xcrun', ['swiftc', join(dir, 'main.swift'), '-o', join(dir, 'policy')], {encoding: 'utf8'});
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(join(dir, 'policy'), [], {encoding: 'utf8'});
  process.stdout.write(run.stdout);
  assert.equal(run.status, 0, run.stderr || run.stdout);
} finally {
  rmSync(dir, {recursive: true, force: true});
}
