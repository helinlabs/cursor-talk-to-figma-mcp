// Which browser origins may talk to the relay.
//
// Browsers attach `Origin` to WebSocket handshakes and cross-origin fetches, so
// it says which page is calling. Only ordinary web pages the relay does not know
// are refused; everything that connects today without being one keeps working:
//   - no Origin: the MCP server, scripts, curl
//   - "null": the Figma plugin UI (a sandboxed iframe)
//   - figma.com, loopback pages, and the console on the relay's own address
//   - non-web schemes (editor webviews, desktop shells)
//   - requests that came through a reverse proxy or tunnel. Those often rewrite
//     `Host`, so it cannot be compared with Origin; access control there is the
//     proxy's job
// RELAY_ALLOWED_ORIGINS (comma-separated, "*" = any) covers a proxy that sends
// none of the headers below.
const PROXY_HEADERS = ["x-forwarded-host", "x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip"];

const LOOPBACK_HOST = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

export function parseAllowedOrigins(value: string | undefined): Set<string> {
  return new Set((value || "").split(",").map((item) => item.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean));
}

export function isAllowedOrigin(headers: Headers, extraOrigins: Set<string>): boolean {
  const origin = headers.get("origin");
  if (!origin || origin === "null") return true;
  if (extraOrigins.has("*") || extraOrigins.has(origin.toLowerCase())) return true;

  let url: URL;
  try { url = new URL(origin); } catch { return true; } // no browser sends this
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;

  if (LOOPBACK_HOST.test(url.hostname)) return true;
  if (url.protocol === "https:" && /^(.+\.)?figma\.com$/.test(url.hostname)) return true;
  if (PROXY_HEADERS.some((name) => headers.has(name))) return true;

  // Parsed with Origin's scheme so a default port compares equal either way.
  try { return new URL(`${url.protocol}//${headers.get("host")}`).host === url.host; } catch { return false; }
}
