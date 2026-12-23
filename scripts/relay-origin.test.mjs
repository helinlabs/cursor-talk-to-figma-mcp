// Which origins the relay accepts, checked against a real relay on a spare port:
// every client that works today must still connect, and an unrelated website must
// get 403 for the handshake, the preflight and plain requests alike.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

const bun = process.env.BUN || "bun";
if (spawnSync(bun, ["--version"]).status !== 0) {
  process.stdout.write("relay origin test skipped: bun not found\n");
  process.exit(0);
}

const port = 48000 + (process.pid % 1000);
const workDir = mkdtempSync(join(tmpdir(), "talk-to-figma-relay-origin-"));
const relay = spawn(bun, ["run", join(process.cwd(), "src/socket.ts")], {
  cwd: workDir,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", RELAY_ALLOWED_ORIGINS: "https://extra.example/" },
});
let output = "";
relay.stdout.on("data", (chunk) => { output += chunk.toString(); });
relay.stderr.on("data", (chunk) => { output += chunk.toString(); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// node:http rather than fetch: fetch will not let a caller set Host or Origin.
function send(method, path, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers });
    req.on("response", (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers })); });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on("error", reject);
    req.end();
  });
}
const handshake = (headers) => send("GET", "/", {
  Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers,
});

const accepted = {
  "no Origin (MCP server, curl)": {},
  "plugin UI": { Origin: "null" },
  "figma.com": { Origin: "https://www.figma.com" },
  "local console": { Origin: `http://localhost:${port}` },
  "loopback page on another port": { Origin: "http://127.0.0.1:5173" },
  "IPv6 loopback": { Origin: "http://[::1]:3055" },
  "console on a LAN address": { Origin: "http://192.168.0.10:3055", Host: "192.168.0.10:3055" },
  "console behind a proxy that keeps Host": { Origin: "https://relay.example", Host: "relay.example:443" },
  "console behind a tunnel that rewrites Host": { Origin: "https://relay.example", "X-Forwarded-Host": "relay.example" },
  "tunnel whose forwarded host is an internal hop": { Origin: "https://relay.example", "X-Forwarded-Host": "10.0.0.7:8081" },
  "editor webview": { Origin: "vscode-webview://abc" },
  "RELAY_ALLOWED_ORIGINS": { Origin: "https://extra.example" },
};
const refused = {
  "unrelated website": { Origin: "https://site.example" },
  "plain http website": { Origin: "http://site.example:3055" },
  "figma.com lookalike": { Origin: "https://figma.com.site.example" },
  "figma.com suffix lookalike": { Origin: "https://notfigma.com" },
  "localhost lookalike": { Origin: "http://localhost.site.example" },
  "loopback address lookalike": { Origin: "http://127.0.0.1.site.example" },
};

try {
  for (let attempt = 0; ; attempt++) {
    try { if ((await send("GET", "/health", {})).status === 200) break; } catch { /* starting */ }
    if (attempt >= 300) throw new Error("relay did not become healthy");
    await sleep(100);
  }

  for (const [name, headers] of Object.entries(accepted)) {
    assert.equal((await handshake(headers)).status, 101, `handshake: ${name}`);
    const read = await send("GET", "/projects", headers);
    assert.equal(read.status, 200, `GET: ${name}`);
    assert.equal(read.headers["access-control-allow-origin"], "*", `CORS header: ${name}`);
    // No project param: the route itself answers 400, so the request reached it.
    assert.equal((await send("POST", "/script/run", headers)).status, 400, `POST: ${name}`);
    const preflight = await send("OPTIONS", "/exports", headers);
    assert.equal(preflight.status, 200, `preflight: ${name}`);
    assert.match(preflight.headers["access-control-allow-headers"], /X-Figma-Export-Name/, `preflight: ${name}`);
  }
  for (const [name, headers] of Object.entries(refused)) {
    for (const [what, response] of [
      ["handshake", await handshake(headers)],
      ["GET", await send("GET", "/projects", headers)],
      ["POST", await send("POST", "/script/run", headers)],
      ["preflight", await send("OPTIONS", "/script/run", { ...headers, "Access-Control-Request-Headers": "x-forwarded-host" })],
    ]) {
      assert.equal(response.status, 403, `${what}: ${name}`);
      assert.equal(response.headers["access-control-allow-origin"], undefined, `${what} CORS header: ${name}`);
    }
  }
  // The clients the repo's own scripts use: the runtime's global WebSocket.
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}`);
    ws.onmessage = () => { ws.close(); resolve(); };
    ws.onerror = () => reject(new Error("global WebSocket client was refused"));
  });
  process.stdout.write("Relay origin check passed\n");
} catch (error) {
  process.stderr.write(output);
  throw error;
} finally {
  relay.kill("SIGTERM");
  await sleep(100);
  rmSync(workDir, { recursive: true, force: true });
}
