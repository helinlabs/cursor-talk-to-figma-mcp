---
name: figma-product-mcp
description: Open Gymwork Product and GW Apple Watch design files in separate Figma desktop windows and connect the Talk To Figma MCP development plugin in every window. Use for batch startup or repair of the T, C, GW, CO/Condi, D, F Product, and GW Apple Watch Figma workspace; do not use for unrelated Figma editing.
---

# Figma Product MCP

Run the deterministic macOS launcher first. It opens the configured files, separates them into distinct windows, runs `Plugins > Development > Cursor MCP Plugin`, and verifies each connection **against the relay**, not against the plugin panel's text.

```bash
"$HOME/.codex/skills/figma-product-mcp/scripts/run.sh"
```

Which files a run targets comes from [scripts/projects.json](scripts/projects.json): `defaultProjectIDs` with no flags, every project with `--all`, or the ones named by repeated `--project <id>`.

The launcher is idempotent, and it settles that from the **relay first**: before any UI is touched, a project the relay reports connected, speaking the relay's own protocol version, and answering from that same file is already everything a run is for — open, in its own window, plugin live on current code. Those projects are reported `connected` without a single accessibility read. A successful run exits `0`.

This ordering is what keeps a run from destroying the state it is checking. When the accessibility tree is unavailable, `projectWindow()` can never find a window, so the old open-first flow re-opened every file's URL on every run and Figma accumulated a window per project per attempt.

## After deploying new plugin code

Figma only re-reads `code.js` when the plugin is **run again**, so a relay/MCP update alone leaves Figma on the old code. The launcher handles this: a window whose plugin reports a different protocol version than the relay counts as stale and is re-run automatically. To re-run every window regardless:

```bash
"$HOME/.codex/skills/figma-product-mcp/scripts/run.sh" --all --force-reconnect
```

Without this, a connected-but-stale window looks healthy and is skipped — which is exactly how a plugin deploy silently fails to land.

`--force-reconnect` drives the Plugins menu, so it needs the renderer accessibility tree. When that tree is down, a project already verified against the relay as connected **and** on the relay's own protocol version keeps its channel and the report says so per project (`forced re-run skipped, no renderer accessibility tree ...`). Nothing is stale in that case, so nothing is lost — but if you actually deployed new plugin code and see that line, the deploy has **not** landed and the re-run must be done by hand.

## Reading a failed run

Every run writes its JSON report to `~/.talk-to-figma/launcher-report.json` (and prints it to stdout, plus stderr when the run failed). Each project carries a `status`, a human `detail`, and — when the plugin handshake gave up — the `step` that gave up:

| `step` | What it means |
|---|---|
| `open_failed` | The file could not be matched to any window. With `renderer_accessibility` as the step this is **not** about the file — see the row below. Without it, the file genuinely did not open before the timeout. |
| `renderer_accessibility` | Figma's renderer accessibility tree never populated, so no tab is visible **and no window can be told apart from another** — unasked, every Figma window answers `AXTitle` `"Figma"`. Figma is Electron and Chromium exposes only the native window shell until an assistive client opts in. The launcher sets `AXManualAccessibility` itself, but on Figma 126.8.16 (Electron/Chrome 148, macOS 26.6.1) that set call **returns `.success` and is then ignored** — measured: 90s of polling, 0 web areas, descendant count frozen at 532/window. `AXEnhancedUserInterface` is rejected outright (`kAXErrorNotImplemented`). So a blanket failure across every project is this, not a tab or file problem, and waiting longer does not fix it. The launcher no longer stops there: it falls back to the **window server**, whose `kCGWindowName` still carries the file name the AX title would have had. That fallback needs Screen Recording granted to the relay runtime, so if this step appears anyway, check that first — and check `--doctor`'s `screenLocked`, since a locked console produces exactly this picture (the launcher now reports that case as `screen_locked`). |
| `screen_locked` | The macOS console session is locked (`CGSSessionScreenIsLocked`, front process `loginwindow`). Figma cannot become the active app, so its menu bar never grows a **Plugins** menu and the renderer tree reads empty — before this check it surfaced as a blanket `renderer_accessibility`, and relaunching Figma did not help. The launcher now checks this before touching any UI: projects the relay already has connected stay `connected`, the rest are reported `screen_locked` and nothing is opened. Only a person can fix it — unlock the Mac's console (screen sharing works), then rerun. `--doctor` shows it as `screenLocked`. |
| `relay_unreachable` | The relay did not answer `/channels` across 4 patient attempts (8s each) **and** the renderer accessibility tree is down. With neither, the launcher cannot tell which projects are fine or find any window, so it opens nothing (re-opening would only stack duplicate windows) and exits `1`. Usually the relay is alive but starved — check host load and `curl http://127.0.0.1:3055/channels`, then poll `--dry-run`. |
| `renderer_accessibility` on every project **with the relay listing no plugin at all** | Figma has no renderer left: `ps -axo ppid,command \| grep 'Figma Helper' \| grep -c type=renderer` prints `0` (`--doctor` reports it as `rendererProcesses`). macmini_m1, 2026-11-11: every helper under the Figma process had died at once (2026-11-10 19:35:40, the same second the relay/MCP/health services restarted) and only the GPU and utility helpers came back, so all ten windows were shells with a title and no document for 15 hours. No plugin can run there and waiting does not help. **A normal run now handles this itself**: when the renderer tree is down, the screen is unlocked, the relay answers and lists *no plugin at all*, a window exists and this Figma has *zero* renderer processes, it presses `Help > Troubleshooting > Reload All Tabs` once (a native menu item, reachable without the renderer tree; pressed directly, no menu is left open), waits up to 120s for renderers and the tree, and then carries on opening and attaching as usual. The report's top-level `recovery` field says it did so and what came back. It never presses it while any plugin is live (a reload would drop it) or while renderers exist (Figma 126.8.16 merely not exposing its tree), and it never restarts Figma. After the reload the document web areas return but the tab strip may expose no `AXTab`, so the launcher accepts a window titled after the file, that no other configured project resolves to, as that file's own window. If `recovery` says the item could not be found or no renderer came back, press it by hand or restart Figma. |
| `focus_window` | The project window never became Figma's key window. |
| `separation_failed` | The file opened as a tab in a window that already holds another configured file, and the launcher could not move it to a window of its own. The tab's context menu is opened with the tab's own `AXShowMenu` first (no pointer, no frontmost requirement); the synthetic right-click is the fallback, after Figma is activated and the window raised. Before 2026-11-12 the right-click was the only path and ran without activating Figma, so another app's window over the tab strip swallowed it — macmini_m1, GW_Foundation newly added, opened inside the CO_Product window. A tab moved by hand (`Move to Another Window > New Window`) is picked up by the next run. With the detail `No tab for this file is exposed to accessibility and its window could not be told apart by title`, a file opened by that same run was still loading; the launcher now waits up to 15s for its tab or title, so if it still appears, rerun once before touching any window, and check with `--doctor` that the file did not end up as a tab in another project's window (one of the two names is then missing from `windowMenuItems`) — a background tab can lose its link to Figma's servers. |
| `plugins_menu_missing` | Figma's menu bar had no **Plugins** menu. Figma rewrites the menu bar per key window and a **file-browser (Recents) window has no Plugins menu at all** — the report's `menuBar` field shows what was there instead. |
| `plugins_menu_press` / `plugin_menu_item_press` | The menu item was found but would not activate. |
| `plugin_menu_item_missing` | `Cursor MCP Plugin` is not under `Plugins > Development` in that window, **and** the editor's own Actions panel (toolbar `Actions` → `Cursor MCP Plugin  Development`) did not offer it either. The launcher tries that panel by itself when the native menu lacks the item: macmini_m1, 2026-11-20 — after a Figma restart with 26 windows the native Plugins menu held only a disabled `Manage Plugins…` in every window, loaded documents included, while the Actions panel ran the plugin. The same day six windows showed Figma's "Something went wrong..." page inside a web area still titled `<file> – Figma`; the launcher now counts that page (heading + Reload button) as a crashed renderer and presses Reload before looking for the plugin. Right after such a reload the plugin may not be registered yet — rerun once. |
| `renderer_crashed` | The window's Figma renderer had crashed (title and shell intact, but the document replaced by a "Something went wrong" page) and the launcher's Reload click did not bring it back. The launcher repairs this automatically before touching the plugin, so seeing it means the reload itself failed — or that a freshly opened/moved window showed neither its document nor a Reload button within `--timeout` (still loading; rerun before treating it as a crash). Before reporting it, the launcher looks at these windows once more after all other projects are done and runs the plugin where the document has appeared by then (macmini_m1, 2026-12-27: the run began as Figma was starting; T and CA_Product were reported crashed and the next run connected both in 10s). |
| `connect_timeout` | The plugin ran, but the relay never reported it connected — or it reconnected still speaking the old version, meaning Figma reloaded stale `code.js`. Before reporting this, the launcher asks the relay again, waits up to 20s for stragglers and runs the plugin once more where it is still missing (nothing new is started later than 750s into the run). Added after macmini_m1, 2026-12-23: under host load ~60 four of six reported timeouts had connected 42-45s before the report was written. If it still appears on a loaded host, poll `--dry-run` for a minute before doing anything else. |
| `connect_timeout` on most projects **with the Plugins menu left open** | The native menu press was swallowed. macmini_m1, 2026-12-14 (Figma restarted under host load ~190, 16 windows): `Cursor MCP Plugin` was listed and enabled, AXPress returned success, no plugin dialog opened and the Plugins menu stayed open — three runs in a row, also at load 8. The launcher now treats a Plugins menu still open 3s after the press as a press that did nothing, closes it (AXCancel, then Escape) and runs the plugin from the editor's Actions panel. Unlike the late connect under load, waiting and `--dry-run` do not clear this one. |
| `connect_timeout` on **every** project with the relay listing no plugin | Figma could not become the active app. macmini_m1, 2026-12-26: unanswered macOS consent dialogs (`UserNotificationCenter`, screen recording) held the front, the native `Cursor MCP Plugin` press returned success and did nothing, and the menu closed by itself. The launcher now detects this, says so on stderr (`Figma cannot become active (front: ...)`) and runs the plugin from the Actions panel with accessibility presses only, never pointer clicks. The dialogs still need a person: do not press their buttons from a session. |
| `link_down` status | The plugin is connected but the tab's **document cannot reach Figma's servers** (a lookup of a nonexistent id failed with Figma's own `Unable to establish connection to Figma`, on every one of `--link-probes` probes in a row). Re-running the plugin does not fix this; the tab must be reloaded from the server, which a normal run does by itself — see *Link-down tabs* below. The `step` says why this tab was left alone instead: `busy` (requests were running/queued on it), `renderer_accessibility` / `window_missing` (its window could not be found — e.g. a locked console), `unsaved_changes` (closing the tab asked about unsaved work; Cancel was pressed and nothing was discarded — a person must look), `waiting_on_first_repair` (an earlier tab's repair did not restore its link, so this one was not touched), `close_tab_missing` / `close_tab_no_effect` / `close_tab_unreachable` (the tab's context menu did not open and the window could not be proven to be Figma's front window showing this file, so File → Close Tab was not pressed — it would have closed another file's tab) / `save_and_reload_*`, or `repair_disabled` (`--no-link-repair`). |
| `link_down_after_repair` | The tab was reloaded and the plugin re-attached, but the document still cannot reach Figma's servers. Then it is Figma itself (offline, or a stuck desktop session) — a person decides on restarting Figma. |

**A run that times out with no report** (the broker's `run-broker.sh 시간 초과`, empty output, last report `repair_in_progress`) is usually AX cost, not a Figma fault. macmini_m1, 2026-11-23: after a Figma restart 26 windows were open — the 11 project windows, 4 duplicate project windows and 11 `Recents` windows holding only the Home tab — and under host load ~55 one AX read cost ~55ms, so walking one window's full tree took 17s. The tab lookup walked every window's whole tree, document included, per project and repeatedly, and the action hit its 900s limit with 10 of 11 plugins down. Tab lookups now walk only the tab strip (a web area titled exactly `Figma`) and skip document web areas; the same run then finished in 28s. If it happens again, count windows first (`--doctor` → `axWindowCount`): `Recents` windows with only a Home tab and duplicate windows of a configured file hold nothing and can be closed with their close button before rerunning.

Exit codes: `0` everything connected · `1` one or more projects failed (read the report) · `2` usage / config / Accessibility problem · `75` a repair was already running so this run did nothing (**not** a failure — poll `--dry-run` until it reports connected) · `70` unexpected error.

Repair runs are serialised: the mutating path holds an exclusive `flock` on `~/.talk-to-figma/launcher.lock`, because two runs clicking Figma's menus at once fight over which window is frontmost. `--dry-run` never takes the lock, so status checks are always free. The lock is held by the kernel and released when the process exits, so a killed run cannot strand it.

`--dry-run` touches no UI and doubles as a status report: it lists each configured project with its live plugin version, channel, and whether it is connected, stale, or missing.

**Memory pressure a few minutes after Figma starts** (`JetsamEvent-*.ips` 6-8 minutes after the Figma process start time, 16-17 `codex` processes in Figma's coalition). Figma desktop checks for the Codex CLI by running `codex plugin list` with no timeout, in the environment of a login shell (`$SHELL -l -i -c "env -0"`). On macmini_m1 that command hangs, and every Figma start left 5.9-11.0 GB of them behind (2026-12-22 to 12-26, eight of ten Jetsam events). The launcher therefore starts Figma with `SHELL=/usr/bin/false` and `PATH=/usr/bin:/bin:/usr/sbin:/sbin`: the shell lookup fails, Figma keeps its own environment, and `codex` is not found (exit 127). Check with `ps eww -p <Figma pid> -o command | tr ' ' '\n' | grep -E '^(SHELL|PATH)='` and `pgrep -P <Figma pid> codex`. This only covers a Figma the launcher started; one opened from the Dock or with `open` still inherits the usual environment, so let the launcher start it. Do not kill `codex` by name: the ChatGPT app and slack-codex-bridge run their own.

**A restart that comes back just as stuck** (`renderer_accessibility` on every project, `--doctor` with `axWindowCount: 0` and 80+ `rendererProcesses`, swap full). Figma reopens every window it had, so duplicate windows of the configured files return with each restart and use up the memory again. macmini_m1, 2026-12-29: 25 windows for 12 files, two restarts failed the same way, and the first start with 12 windows connected everything. The launcher now drops those duplicates from Figma's `settings.json` right before it starts Figma (stderr: `restored windows trimmed from N to M`; the previous file stays next to it as `settings.json.before-launcher-trim`). Windows holding any other file or tab groups are never dropped. It does nothing while Figma is running, so a stuck Figma still has to be ended first, by PID and only when the relay lists no live plugin; let the launcher start it again.

## Link-down tabs

A connected plugin only proves the tab runs. From 2026-10-30 20:07 KST all eight product tabs on macmini-1 kept a live, current plugin while every server lookup failed — 38 hours, because the launcher only asked the relay whether a plugin was connected. A normal run now also probes each connected project's link (the same nonexistent-id lookup as the health watch's deep check) and, for a tab that failed every probe in a row **and has no requests running or queued**:

1. presses Figma's **Save and reload** banner in that window if it is there (*A new version of Figma Design is available …*); otherwise
2. closes that file's tab (its own context menu → *Close Tab*, falling back to *File → Close Tab*) and opens the file's URL again — stopping, with Cancel, if Figma asks about unsaved changes;
3. re-attaches the plugin and probes the link again; only an answered probe counts as connected.

Tabs are repaired **one at a time, each proven before the next**: when every tab is down at once the cause may be Figma itself, and a reopened file would come back just as cut off. The first repair that does not bring its link back stops the rest (`waiting_on_first_repair`), and its own result says `link_down_after_repair` — that is the point to involve a person about Figma itself.

Only the target window is raised; the other windows keep their channels. `--link-check` is the read-only view of the same decision (no lock, no UI): per project the probes, the load and `linked` / `inconclusive` / `busy` / `repair`. A slow probe (`no answer in 15s`) is inconclusive and never triggers a reload. `--no-link-repair` reports link-down tabs without reloading them.

The health watch (`src/health_watch`) shows the same recovery on its card once a project has been link-down for 15 minutes (`HEALTH_LINK_REPAIR_MS`), and runs it by itself: by default this skill's installed `scripts/run-broker.sh` (when present), overridable — or switched off with `off` — via `HEALTH_LINK_REPAIR_CMD`. The first run goes as soon as an incident has an idle link-down tab; while the incident lasts it retries hourly (`HEALTH_LINK_REPAIR_RETRY_MS`), or after 10 minutes when the run met another launcher's lock (exit 75). Runs are appended to `~/.talk-to-figma/link-repair.log`; the watcher's `/status` shows them under `linkRepair`.

## Fallback

If the launcher exits nonzero, read [references/fallback.md](references/fallback.md) and the report's `step`, and use Computer Use only for projects whose status is not `connected`. Retry each failed project at most once, then report the remaining blocker instead of looping.

Use `scripts/run.sh --dry-run` for configuration checks that must not operate Figma.

## Installing / updating on a device

The launcher that runs lives at `~/.codex/skills/figma-product-mcp`, **not** in this repo. Changes here reach a machine only through:

```bash
./scripts/install.sh          # code only; keeps the device's projects.json
./scripts/install.sh --with-config   # also take the repo's projects.json
```

`install.sh` prints a diff when the two `projects.json` files disagree rather than picking a side silently.

## 기기에서 고쳤다면 되돌릴 것

`~/.codex/skills/figma-product-mcp` 는 산출물이면서 **실제로 돌아가는 사본**이라, 실행이 실패하면 수정이 거기서 일어난다. 그대로 두면 다음 `install.sh` 가 `git pull` 과 함께 조용히 덮어쓴다. 오류도 안 나고, 고친 사람은 이미 세션을 끝낸 뒤다.

```bash
./scripts/skill-pr.sh    # 산출물 -> 레포 -> 브랜치 -> PR
```

브로커에서는 `figma-skill-pr` 액션이 같은 일을 한다. 레포가 main 이 아니거나 커밋 안 된 변경이 있으면 중단하고, 차이가 없으면 아무것도 하지 않는다. 리뷰와 머지는 사람이 하고, 머지한 뒤 `figma-skill-install` 을 돌리면 기기와 레포가 다시 맞는다.

**PR 본문은 무엇을 왜 고쳤는지 모른다고 적는다.** 기기는 그걸 알 수 없고 그 맥락은 수정을 한 세션에 있다. 리뷰에서 채울 것.
