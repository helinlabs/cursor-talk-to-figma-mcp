# Talk to Figma MCP (local fork)

A Model Context Protocol (MCP) integration between an AI agent (Claude Code, Cursor)
and Figma — it lets the agent read designs and modify them programmatically.

This fork can run locally over stdio or as a long-lived Streamable HTTP MCP
service behind a Nexus tunnel. The sections below cover both modes.

For agent-driven provisioning on another Mac, copy the single Korean prompt in
[`skills/setup-cursor-talk-to-figma/assets/one-shot-prompt.ko.md`](skills/setup-cursor-talk-to-figma/assets/one-shot-prompt.ko.md).
Agents with repository skills can use
[`$setup-cursor-talk-to-figma`](skills/setup-cursor-talk-to-figma/SKILL.md).

The default setup runs locally, but the relay, MCP server, and Figma plugin are
independent processes and may run on different machines.

## Architecture

Four pieces talk in a pipeline:

```
AI agent ⇄(stdio or HTTP :3056)⇄ MCP server ⇄(WebSocket)⇄ Relay (:3055) ⇄(WebSocket)⇄ Figma plugin
```

| Piece | Where | Role |
|---|---|---|
| **MCP server** | `src/talk_to_figma_mcp/server.ts` | Exposes ~50 tools over stdio or Streamable HTTP; talks to the relay. HTTP sessions are isolated and each owns its relay connection. |
| **Relay** | `src/socket.ts` (port 3055) | Routes messages between MCP server and plugin by channel. Also serves a web console. Runs as a background service (launchd). |
| **Figma plugin** | `src/cursor_mcp_plugin/` | Runs inside Figma (`code.js` + `ui.html`). Has Figma API access, no filesystem. Not bundled — the source files are the runtime. |
| **Web console** | served by the relay at `/console` | Live view of channels, documents, and requests. The Navigator tab browses the disk index three levels deep and drives the live preview: drag to pan, scroll to zoom, or use the arrow/zoom/fit buttons (they move Figma's real viewport). |
| **Live preview stream** | `src/webrtc/` + `src/window_agent/` | The preview is WebRTC: a per-window agent (ScreenCaptureKit + hardware H.264, ~0.2-0.8 Mbps) feeds RTP to each viewer, browser ⇄ capture machine directly (STUN only, no TURN — on ICE failure the console falls back to the old 2s JPEG frames). Quality presets (fps/resolution/bitrate) apply live from the console and persist per browser. **Control mode** (opt-in toggle) sends clicks and an allowlisted key set (`\` UI toggle, Esc, arrows, zoom shortcuts) into the real window — delivered via `CGEventPostToPid` with brief app activation and focus restore, so the operator's cursor never moves and their focus comes back within a second. Input needs an Accessibility grant for the relay process on the capture machine. |

> macOS-only as written: the relay is installed as a launchd LaunchAgent.

## First-time setup

### 0. Prerequisites

- **Bun** — `curl -fsSL https://bun.sh/install | bash`
- **Figma desktop app**

### 1. Install dependencies

```bash
bun install
```

### 2. Start the relay as a background service

```bash
./scripts/relayctl.sh install     # registers a launchd agent and starts it
./scripts/relayctl.sh status      # 🟢 running (pid …) — http://localhost:3055/console
```

The relay now **auto-starts at login** and **auto-restarts if it crashes** — you
never have to keep a terminal open for it. It runs `bun run src/socket.ts` on
port 3055.

Control it any time with `./scripts/relayctl.sh <cmd>`:

| Command | What it does |
|---|---|
| `status` | running? + crash count + recent log |
| `restart` | reload after editing `src/socket.ts` |
| `stop` / `start` | stop (won't auto-restart) / start |
| `logs` | follow `.relay/relay.log` |
| `crashes` | list abnormal exits (timestamps + reason) |
| `uninstall` | remove the launchd agent |

> Prefer a foreground/dev run instead? `bun socket` works too — but don't run it
> while the service is up (both would fight for port 3055).

### 3. Link the Figma plugin

1. Figma → **Plugins → Development → Import plugin from manifest…**
2. Select `src/cursor_mcp_plugin/manifest.json`.
3. Run it: **Plugins → Development → Talk To Figma MCP Plugin**.
4. In the plugin window click **Connect**. It defaults to
   `ws://localhost:3055`; enter a reachable `ws://` LAN address or a `wss://`
   remote address when the relay runs on another computer. Give the plugin a
   recognizable device name. The relay groups the
   connection by Figma file/project automatically; random channel ids are now
   internal compatibility details.

The plugin header shows a **build badge**: `build <hash> · loaded HH:MM:SS`. The
hash is a content hash of the on-disk plugin files (fetched from the relay), and
`loaded` is the time it last started — so you can always confirm Figma reloaded
the latest code after an edit.

For a remote relay, expose port 3055 through a firewall/VPN or TLS reverse
proxy, then pass the same endpoint to the MCP server, for example
`--server=wss://relay.example.com/talk-to-figma/`. The web console identifies
connections by device name, local/LAN/external scope, and address. Browsers do
not expose the operating-system hostname, so the plugin device name is an
editable value; the MCP server uses its host name automatically.

The relay itself does not authenticate clients. Do not expose it directly to
the public internet; put it behind an authenticated `wss://` reverse proxy or a
private VPN/network.

It does refuse browser pages from unrelated websites. The Figma plugin, the
console, localhost pages, non-browser clients, and requests arriving through a
reverse proxy are accepted without configuration. If a page you trust gets
`403 Origin not allowed`, start the relay with
`RELAY_ALLOWED_ORIGINS=https://your.host` (comma-separated).

### 4. Point your AI client at the local MCP server

This fork runs the MCP server **straight from source** (no build step). Configure
your client with **absolute paths**.

**Claude Code** — one-liner (run from the repo root):

```bash
claude mcp add TalkToFigma -- "$(which bun)" "$(pwd)/src/talk_to_figma_mcp/server.ts"
```

…or edit a project `.mcp.json` / `~/.cursor/mcp.json` directly:

```json
{
  "mcpServers": {
    "TalkToFigma": {
      "command": "/absolute/path/to/bun",
      "args": ["/absolute/path/to/repo/src/talk_to_figma_mcp/server.ts"]
    }
  }
}
```

> **Important:** each AI session spawns its **own** MCP server process, and that
> process reads `server.ts` **once at spawn**. After you edit `server.ts`,
> reconnect (`/mcp` → reconnect, or start a new session) so the change is picked
> up — there is no hot reload. See the workflow table below.

### Long-lived HTTP mode (Nexus tunnel)

Run one MCP service on the Figma Mac, bound to loopback only:

```bash
NEXUS_TUNNEL_PUBLIC_BASE="https://nexus.helinlabs.com/tunnel/svc/<endpoint>/figma-mcp" \
  bun src/talk_to_figma_mcp/server.ts --http --port=3056
```

The MCP endpoint is `/mcp`; `/health` is a local health check. Register port
3056 as a Nexus tunnel service and point clients at:

```text
https://nexus.helinlabs.com/tunnel/svc/<endpoint>/figma-mcp/mcp
```

HTTP-mode `export_node_as_image` writes into
`~/.macfleet/figma-exports/` and returns an authenticated Nexus download URL
instead of a path on the remote Mac. Random file names and a 24-hour TTL are the
defaults; `FIGMA_EXPORT_DIR` and `FIGMA_EXPORT_TTL_HOURS` override them. The
legacy `BROKER_PUBLIC_BASE` variable is accepted only as a compatibility input.
For security, HTTP clients cannot provide `outputPath`; remote exports are
confined to this directory.

Sessions a client abandons are closed by a sweep. `MCP_SESSION_IDLE_MS`
(default 30 min) and `MCP_SESSION_STREAM_IDLE_MS` (default 2× that, for a
session holding a GET stream) bound idle sessions; a session with work in flight
— an open request, a plugin round-trip, a bulk job — is kept only while that
work makes progress, and is closed after `MCP_SESSION_BUSY_IDLE_MS` (default 2 h)
with no progress. Every HTTP call to the relay is bounded by
`FIGMA_RELAY_HTTP_TIMEOUT_MS` (default 15 s). `/health` separates the two:
`oldestIdleSeconds` covers idle sessions, `oldestBusySeconds` the busy ones
(since their last progress), `busyReasons` says what holds them
(`inflight` / `pendingRequests` / `bulkJobs`), and `sessionsStalled` /
`sessionsEvictedStalled` count busy sessions that stopped moving.

### 5. Connect and use

In the AI client:

1. `list_figma_projects` — see connected projects, connection counts, and load.
2. `use_figma_project` with a document name or file key. The relay selects the
   least-loaded healthy plugin connection automatically.
3. Use the tools (see [MCP Tools](#mcp-tools)). If exactly one project is live,
   ordinary tools select it automatically.

## Where to look / what to check

| What | Where |
|---|---|
| **Web console** (channels, device/address identity, running and pending work) | http://localhost:3055/console (or `/`) |
| Channels + documents as JSON | http://localhost:3055/channels |
| Project connections and recommended targets | http://localhost:3055/projects |
| Workload, in-flight requests, and bulk jobs | http://localhost:3055/status |
| Current plugin build hash (matches the plugin badge) | http://localhost:3055/plugin-version |
| Managed export gallery JSON / files | http://localhost:3055/exports |
| Figma's current viewport (and where the console's pan/zoom posts) | `GET`/`POST` http://localhost:3055/navigator/viewport |
| Relay health (running? crashes?) | `./scripts/relayctl.sh status` |
| Relay logs / crash history | `./scripts/relayctl.sh logs` · `crashes` · files under `.relay/` |
| Which plugin code Figma loaded | the **build badge** in the plugin window |

## Protocol compatibility

The relay, MCP server, Figma plugin, and dashboard send protocol version
`2.2.0` during their WebSocket handshake. Versions with the same major number
are compatible. A missing or different major version is rejected before join
or command routing with an actionable `protocol_mismatch` message; rebuild or
reconnect the MCP server and re-run the Figma development plugin to update it.

Protocol v2 negotiates optional capabilities during the handshake. New v2
peers use binary WebSocket frames for images while older v2 peers keep the
base64 compatibility path. The relay records only transfer metadata, and the
Bun MCP server either writes bytes directly to `outputPath` or converts them to
base64 only for a final inline MCP image response.

During development, backward-compatible features increment the v2 minor/patch
version. Formal release versions and tags are managed separately.

The dashboard starts a live preview only while a viewer has opened a specific
project detail. The default `Figma app window` mode captures a matching on-screen
local macOS Figma window by CoreGraphics window id every two seconds and requires
Screen Recording permission for the relay/Bun process. It still works when the
window is partly covered, but minimized windows are unavailable. `Design node export` uses the connected Figma
plugin instead, works even when the app window is covered, and updates after
selection/document changes. With no viewers, neither capture path runs.

Inline MCP images and live previews are not stored. Pass `saveToGallery: true`
to `export_node_as_image` or `get_current_figma_screenshot` to upload a managed
copy to the relay gallery. The dashboard lists files, thumbnails, count, and
total size and can delete files older than a chosen number of days or delete the
entire gallery. Managed files live under `.relay/exports`, are automatically
deleted after 30 days by default, and can be configured with
`TALK_TO_FIGMA_EXPORT_DIR` and `TALK_TO_FIGMA_EXPORT_RETENTION_DAYS`. Explicit
arbitrary `outputPath` files remain user-managed and are never deleted by the
dashboard.

## Health watch verdicts

The watcher's Slack card distinguishes **plugin connected to the local relay**
from **document server lookup succeeded**. A running plugin does not establish
that an unloaded node can be fetched from Figma.

The document lookup allows 15 seconds (inside the existing 45-second command
budget). Figma's own connection error is reported as a document lookup failure;
a local timeout is reported as an inconclusive delay. Neither observation proves
missing nodes or data loss. The existing second probe still absorbs a transient
failure. The incident duration and poll count describe the overall watcher
incident, not a continuous failure of every file.

Project error summaries are capped at 180 characters; full probe detail remains
available at `http://localhost:3057/preview`. Outgoing Slack text is capped at
3,900 UTF-8 **bytes** (Slack's limit is bytes, and hangul is three each). A
`msg_too_long` rejection retries once at 2,000 bytes, keeping the same message
timestamp. Only `message_not_found` creates a replacement
card; authentication, permission and transient errors cannot create duplicates.

### When the watcher acts by itself, and when it says it again

The watcher runs the device's launcher (`~/.codex/skills/figma-product-mcp/scripts/run-broker.sh`,
the same script as the `figma-open-projects` broker action; `HEALTH_LINK_REPAIR_CMD=off` disables it)
for two causes, on one clock:

| Cause | Sent after | Knob |
|---|---|---|
| A document lost Figma's servers (plugin connected) | 15 min, idle tabs only | `HEALTH_LINK_REPAIR_MS` |
| A required project has **no plugin** | 10 min | `HEALTH_PLUGIN_REPAIR_MS` |

Inside an incident it runs again while the cause lasts: hourly after a run that
finished (`HEALTH_LINK_REPAIR_RETRY_MS`); with plugins still missing after a failed
run, 10 → 20 → 40 → 60 min; every 10 min (`HEALTH_REPAIR_BUSY_RETRY_MS`) after a run
that touched nothing — exit `75` (another launcher holds the lock; never a failure)
or a locked screen. Something that broke after the last run started does not wait
for that run's clock. The card carries the launcher's own reason when a run could
not work — a locked console is named as such, with who has to unlock it.

An edit to a Slack message notifies nobody, so inside a running incident two things
are posted as a **new top-level message** (which then becomes the card that is
rewritten, and the old card is cut down to a pointer):

- **전면 끊김** — no required project has a plugin, or the relay is gone, held for
  3 min (`HEALTH_TOTAL_OUTAGE_CONFIRM_MS`) so a relay restart pages nobody. Once per
  total outage.
- **다시 알림** — an hour since the incident's last alert (`HEALTH_REALERT_MS`). After
  the first reminder an unchanged picture repeats only every 6 h
  (`HEALTH_REALERT_UNCHANGED_MS`); a changed one is news again after an hour.

`GET :3057/` shows both under `linkRepair` (last run, its outcome, `pluginDownSince`)
and `alerts`. `scripts/health-outage-policy.test.mjs` replays the 2026-11-10 outage
(14 h 46 min with every plugin gone, one edited card, no launcher run) against these
rules, and `scripts/health-outage-recovery.test.mjs` drives the real watcher through
it with stand-ins for the relay, Slack and the launcher.

Deploy watcher changes with `./scripts/health-watchctl.sh restart`. These changes
use the existing plugin's `timeoutMs` parameter, so neither the Figma plugin nor
the relay needs restarting. Validate the live `/preview` and the Slack card after
deploying. Run `npm run test:console` for the report-policy regressions.

## Editing — what makes a change take effect

There is no build step for any piece; each just needs the right reload:

| You edit… | To apply it |
|---|---|
| `src/socket.ts` (relay) | `./scripts/relayctl.sh restart` |
| `src/cursor_mcp_plugin/code.js` or `ui.html` (plugin) | Re-run the plugin in Figma (the badge hash changes) |
| `src/talk_to_figma_mcp/server.ts` (MCP server) | Reconnect MCP in the agent (`/mcp`) or start a new session |

A handy throwaway tester that talks to the live plugin over the relay without
going through an AI session:

```bash
bun scripts/figma-test-client.mjs <channel> <command> '<paramsJson>'
# e.g.
bun scripts/figma-test-client.mjs abc12345 get_document_info '{}'
```

## MCP Tools

### Document, selection & navigation
- `get_document_info` — current page info + child list (image-fill nodes flagged with `hasImageFill`)
- `get_selection` / `read_my_design` — current selection
- `get_node_info` / `get_nodes_info` — node detail; supports `fields`/`maxDepth` shaping and `includeHash` (a stable `subtreeHash` for change detection). Image-fill nodes carry `hasImageFill`.
- `get_frame_context` — **one-shot, RN-ready digest of a screen subtree**: OS chrome + hidden nodes dropped; each node carries relative bounds, text + typography, flex layout, resolved semantic tokens, and `hasImageFill`. Replaces several round-trips.
- `list_pages` / `set_current_page` / `get_node_by_key` / `diagnose_pages`
- `set_focus` / `set_selections`
- `get_viewport` / `set_viewport` — read and drive what the user is looking at (pan by canvas units or by a fraction of the screen, absolute or relative zoom, fit selection/page/node) without touching the selection. This is what the web console's preview pan/zoom controls call.

### Design-system / tokens
- `get_design_system_info` — components, styles, variables (with keys)
- `get_nodes_design_info` — per-node provenance (which component / variable / style each node references)
- `scan_design_usage` — design-system usage analysis

### Export
- `export_node_as_image` — export a node as **PNG / JPG / SVG / PDF**.
  - `outputPath` → the bytes are **saved to that file** (parent dirs auto-created) and the tool returns `{ path, nodeName, width, height, bytes }` — no inline base64 to wrangle.
  - In HTTP mode, omitting `outputPath` saves to the dedicated export directory and returns `{ url, expiresInHours, ... }`; the file is served from `/files/<random-id>.<ext>`.
  - SVG always carries **real, renderable colors**. Pass `includeColorTokens: true` to also get `colorTokens` (`[{ token, hex, property }]`, document order) — the authoritative list of which color variable each paint is bound to, so the caller can inject its own `{{token}}` placeholders. (The plugin never mutates the SVG.)

### Creating & modifying
- `create_rectangle` / `create_frame` / `create_text`
- `scan_text_nodes` / `set_text_content` / `set_multiple_text_contents`
- `set_layout_mode` / `set_padding` / `set_axis_align` / `set_layout_sizing` / `set_item_spacing`
- `set_fill_color` / `set_stroke_color` / `set_corner_radius`
- `move_node` / `resize_node` / `delete_node` / `delete_multiple_nodes` / `clone_node`

### Components
- `get_styles` / `get_local_components` / `create_component_instance`
- `get_instance_overrides` / `set_instance_overrides`

### Annotations & prototyping
- `get_annotations` / `set_annotation` / `set_multiple_annotations` / `scan_nodes_by_types`
- `get_reactions` / `set_default_connector` / `create_connections`

### Connection management
- `list_figma_projects` / `use_figma_project` — project-first discovery and connection
- `get_figma_workload` — plugin/MCP connection counts and queued work
- `get_current_figma_screenshot` — capture the matching local Figma app window
- `list_figma_channels` — list relay channels and which document each is on
- `join_channel` — legacy low-level compatibility tool
- `start_bulk_operations` / `get_bulk_operation` / `cancel_bulk_operation`

### MCP prompts
`design_strategy`, `read_design_strategy`, `text_replacement_strategy`,
`annotation_conversion_strategy`, `swap_overrides_instances`,
`reaction_to_connector_strategy`.

## Best practices

1. Select with `use_figma_project`; channel ids are not needed for normal use.
2. Start from `get_document_info`; for a whole screen prefer `get_frame_context`.
3. Verify changes with `get_node_info` / `read_my_design`.
4. For large designs, rely on the chunked/progress-reporting tools
   (`scan_text_nodes`, `get_frame_context`) and watch the web console.
5. Use `includeHash` to detect which screens changed between runs.

## Credits

Built on [sonnylazuardi/cursor-talk-to-figma-mcp](https://github.com/sonnylazuardi/cursor-talk-to-figma-mcp).
Bulk text replacement and instance-override propagation contributed by
[@dusskapark](https://github.com/dusskapark)
([text demo](https://www.youtube.com/watch?v=j05gGT3xfCs) ·
[overrides demo](https://youtu.be/uvuT8LByroI)).

## License

MIT
