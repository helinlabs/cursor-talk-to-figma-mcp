// Before it starts Figma, the launcher drops duplicate windows of configured
// files from the list Figma restores.
//
// macmini_m1, 2026-12-29: 25 restored windows for 12 files filled swap and hung
// the app after every restart. The first case below is that list.
//
// The pure block is compiled with a driver. Needs swiftc, i.e. macOS; on the
// Linux CI runner only the wiring is checked.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

const source = readFileSync(new URL('../skills/figma-product-mcp/scripts/figma_product_mcp.swift', import.meta.url), 'utf8');
const begin = source.indexOf('// >>> restore-trim-policy');
const end = source.indexOf('// <<< restore-trim-policy');
assert.ok(begin >= 0 && end > begin, 'restore-trim-policy markers missing from the launcher');
const block = source.slice(begin, end);

const launch = source.slice(source.indexOf('func launchFigmaIfNeeded('));
const body = launch.slice(0, launch.indexOf('\n}\n'));
const trimAt = body.indexOf('trimRestoredWindows(');
assert.ok(trimAt > body.indexOf('if let app = runningFigma() { return app }'), 'never while Figma is running');
assert.ok(trimAt < body.indexOf('openApplication('), 'before Figma is opened');
assert.match(source, /configuredURLs: config\.windowOwners\.map/, 'judged against every configured project, not only the targets');

const swiftc = spawnSync('xcrun', ['--find', 'swiftc'], {encoding: 'utf8'});
if (process.platform !== 'darwin' || swiftc.status !== 0) {
  console.log('launcher restore trim policy: wiring ok; decision table skipped (needs swiftc on macOS)');
  process.exit(0);
}

const driver = String.raw`
import Foundation
${block}
var failures = 0
func check(_ ok: Bool, _ what: String) { if !ok { failures += 1; print("FAIL: \(what)") } }
func w(_ keys: String..., grouped: Bool = false) -> RestoredWindow { RestoredWindow(fileKeys: keys, grouped: grouped) }
let files: Set<String> = ["CF", "GW", "ASO", "AW", "IC", "T", "F", "EN", "GF", "CA", "D", "CO"]

let measured = [w("CF"), w("GW"), w("ASO"), w("AW"), w("IC"), w("T"), w("T"), w("F"), w("EN"), w("GF"), w("T"), w("CA"),
                w("EN", "D", "GF"), w("CA"), w("AW"), w("CO"), w("IC"), w("ASO"), w("CO"), w("D"), w("GF"), w("CA"), w("AW"), w("CA"), w("D")]
let kept = restoredWindowsToKeep(measured, configured: files)
check(measured.count == 25 && kept.count == 12, "25 windows become 12, got \(kept.count)")
check(Set(kept.flatMap { measured[$0].fileKeys! }) == files, "every file is still shown")
check(!kept.contains(12), "the shared window goes when each of its files has its own")

check(restoredWindowsToKeep([w("T"), w("T", "X")], configured: files) == [0, 1], "a window with another file stays")
check(restoredWindowsToKeep([w("X"), w("X")], configured: files) == [0, 1], "duplicates of other files are not ours to drop")
check(restoredWindowsToKeep([w("T"), w("T", grouped: true)], configured: files) == [0, 1], "tab groups stay")
check(restoredWindowsToKeep([w("T"), RestoredWindow(fileKeys: nil, grouped: false), w()], configured: files) == [0, 1, 2], "unknown and home-only windows stay")
check(restoredWindowsToKeep([w("T", "D"), w("T")], configured: files) == [0, 1], "a shared window stays while it is the only one with a file")

check(configuredFileKey("https://www.figma.com/design/MS25w/%F0%9F%92%95-Enfit?m=draw") == "MS25w", "file key from the url")

let dir = URL(fileURLWithPath: CommandLine.arguments[1])
let settings = dir.appendingPathComponent("settings.json")
let urls = ["https://www.figma.com/design/T/T_Product?m=draw"]
func put(_ text: String) { try! text.data(using: .utf8)!.write(to: settings) }
func text(_ name: String) -> String { (try? String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)) ?? "" }
let tab = #"{"path":"/file/T","title":"🟣 T_Product","createdAt":1797912538087}"#
let before = #"{"zoomStop":3,"flag":true,"windows":[{"tabs":[\#(tab)],"tabGroups":[]},{"tabs":[\#(tab)],"tabGroups":[]}]}"#
put(before)
check(trimRestoredWindows(settings: settings, configuredURLs: urls) != nil, "a duplicate is trimmed")
let after = try! JSONSerialization.jsonObject(with: Data(contentsOf: settings)) as! [String: Any]
check((after["windows"] as! [Any]).count == 1, "one window left in the file")
check(text("settings.json").contains("1797912538087") && text("settings.json").contains("\"flag\":true"), "other values are unchanged")
check(text("settings.json.before-launcher-trim") == before, "the previous file is kept")
let once = text("settings.json")
check(trimRestoredWindows(settings: settings, configuredURLs: urls) == nil && text("settings.json") == once, "nothing to trim: not rewritten")
put("{broken")
check(trimRestoredWindows(settings: settings, configuredURLs: urls) == nil && text("settings.json") == "{broken", "unreadable: left alone")
exit(failures == 0 ? 0 : 1)
`;

const dir = mkdtempSync(join(tmpdir(), 'restore-trim-'));
try {
  writeFileSync(join(dir, 'main.swift'), driver);
  const build = spawnSync('xcrun', ['swiftc', join(dir, 'main.swift'), '-o', join(dir, 'check')], {encoding: 'utf8'});
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(join(dir, 'check'), [dir], {encoding: 'utf8'});
  assert.equal(run.status, 0, run.stdout + run.stderr);
} finally {
  rmSync(dir, {recursive: true, force: true});
}
console.log('launcher restore trim policy: ok');
