// The plugin talks to the relay the operator chose, and to nothing else.
//
// Upstream shipped GA4 reporting to its own property: every channel_join sent the
// relay address and channel name, and every failed command sent the first 100
// characters of its error, which can quote layer names and text. This is a public fork that
// merges from upstream, so the test is what keeps a merge from bringing it back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) =>
  readFileSync(new URL(`../src/cursor_mcp_plugin/${name}`, import.meta.url), "utf8");

const TELEMETRY = /google-analytics|googletagmanager|measurement_id|api_secret|\banalytics\b|sendBeacon/i;
for (const name of ["ui.html", "code.js", "manifest.json"]) {
  const hit = read(name).split("\n").findIndex((line) => TELEMETRY.test(line));
  assert.equal(hit, -1, `${name}:${hit + 1} reports usage to a third party`);
}

// Absolute addresses written into the plugin: the local relay, the XML namespace (a name),
// and the repository link the About tab opens when clicked.
const ALLOWED = [/^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1)(?:[:/]|$)/, /^http:\/\/www\.w3\.org\//, /^https:\/\/github\.com\/grab\/cursor-talk-to-figma-mcp$/];
for (const name of ["ui.html", "code.js"]) {
  for (const [url] of read(name).matchAll(/\b(?:https?|wss?):\/\/[a-z0-9][^\s"'`<>)]*/gi)) {
    assert.ok(ALLOWED.some((ok) => ok.test(url)), `${name} contains an outside address: ${url}`);
  }
}

console.log("plugin-no-telemetry: ok");
