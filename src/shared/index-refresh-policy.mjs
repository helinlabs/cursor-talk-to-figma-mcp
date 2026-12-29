// ---------------------------------------------------------------------------
// Which pages a background index job is allowed to read.
//
// Why this exists: reading a page means `page.loadAsync()` in the Figma window
// that holds the file, and Figma has no way to unload a page again — the page
// stays in that window's memory until the window is closed. The index job used
// to read every page of every connected file on every run (relay start, and
// daily at 04:00 KST). On macmini-1 (16 GB RAM, 12 files, 135 pages, ~1.3M
// nodes) one run took the Figma app from 33 GB to 51 GB and swap from 23 GB to
// 40 GB, the memory never came back, and on 2026-12-29 the run was followed by
// a Jetsam and then a watchdog panic. Measured the same day on one file:
// indexing T_Product (16 pages, 73k nodes) took its window from 1.2 GB to
// 2.3 GB and it was still at 2.0 GB two and a half minutes after the job ended.
//
// So a page is read only when there is a reason to, and the reasons that cost
// memory (the page is not loaded yet) are rationed:
//
//   new      no slice on disk                           always
//   dirty    the relay holds a change mark              always (page is loaded)
//   changed  the plugin saw a change after the slice    always (page is loaded)
//   rewatch  the plugin watches the page, but started   always (page is loaded)
//            after the slice was built — what happened
//            in between is unknown
//   stale    nobody watches the page and its slice is   daily job only, oldest
//            older than maxAgeMs                        first, within a budget
//
// Everything else is skipped: `covered` (watched without a gap since the slice
// was built, no change seen), `recent` (not watched, but younger than
// maxAgeMs), `deferred` (stale, but this run's budget is spent).
//
// The gap this leaves, on purpose: a page that is not loaded in the window
// cannot report changes, so an edit made to it elsewhere stays invisible to
// search until the rotation reaches it — at worst maxAgeMs plus however many
// runs the budget needs to get through the backlog. Loading every page every
// day to close that gap is what this policy replaces.
//
// Plain .mjs (no types) so the relay (bun) and the node test share one copy.
// ---------------------------------------------------------------------------

export const INDEX_REFRESH_DEFAULTS = Object.freeze({
  // A slice nobody watches is re-read once it is this old.
  maxAgeMs: 7 * 24 * 3600_000,
  // Nodes of not-yet-loaded pages one daily run may read. Measured cost is
  // roughly 10 MB of window memory per 1,000 nodes, so this is about 1 GB.
  staleNodeBudget: 100_000,
});

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// A positive number from an env string, or the fallback. "0" is a valid budget
// (it turns the stale rotation off), so zero is accepted when allowZero is set.
export function parseRefreshSetting(raw, fallback, { allowZero = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0 && !allowZero) return fallback;
  return n;
}

// One slice per page id: the newest wins. Index files have been seen holding
// two slices for the same page (D_Product, 2026-12-29: every page twice, the
// older copy four weeks stale) and search then returned hits from both.
export function newestSlicePerPage(slices) {
  const byId = new Map();
  for (const slice of slices || []) {
    if (!slice || typeof slice.pageId !== "string") continue;
    const seen = byId.get(slice.pageId);
    if (!seen || (finiteNumber(slice.builtAt) ?? -1) > (finiteNumber(seen.builtAt) ?? -1)) {
      byId.set(slice.pageId, slice);
    }
  }
  return byId;
}

// The slices an index file should keep: one per page that still exists.
// Returns the same array when nothing has to go, so callers can skip a rewrite.
export function pruneIndexPages(slices, livePageIds) {
  const live = new Set(livePageIds || []);
  const newest = newestSlicePerPage(slices);
  const kept = (slices || []).filter((slice) => slice && live.has(slice.pageId) && newest.get(slice.pageId) === slice);
  return kept.length === (slices || []).length ? slices : kept;
}

// projects: [{
//   projectKey,
//   listed: [{ id, name }]                     every page of the file right now
//   disk:   [{ pageId, builtAt, nodeCount }]   slices already on disk
//   dirty:  [pageId]                           change marks the relay holds
//   watch:  null | { [pageId]: { since, changedAt } }   what the plugin watches
// }]
//
// `watch: null` means the plugin could not say (an older plugin build): every
// page then counts as not watched, which is the safe reading — nothing is
// skipped as `covered` on a guess.
export function planIndexRefresh({ mode, now, projects, maxAgeMs, staleNodeBudget }) {
  const ageLimit = finiteNumber(maxAgeMs) ?? INDEX_REFRESH_DEFAULTS.maxAgeMs;
  const budget = finiteNumber(staleNodeBudget) ?? INDEX_REFRESH_DEFAULTS.staleNodeBudget;
  const counts = { full: 0, new: 0, dirty: 0, changed: 0, rewatch: 0, stale: 0, covered: 0, recent: 0, deferred: 0 };
  const planned = [];
  const staleCandidates = [];

  for (const project of projects || []) {
    const listed = project.listed || [];
    const entry = { projectKey: project.projectKey, read: [], everyPage: false };
    planned.push(entry);

    if (mode === "full") {
      for (const page of listed) {
        entry.read.push({ id: page.id, name: page.name, reason: "full" });
        counts.full++;
      }
      entry.everyPage = true;
      continue;
    }

    const slices = newestSlicePerPage(project.disk);
    const dirty = new Set(project.dirty || []);
    const watch = project.watch && typeof project.watch === "object" ? project.watch : null;

    for (const page of listed) {
      const slice = slices.get(page.id);
      const builtAt = slice ? finiteNumber(slice.builtAt) : null;
      let reason = null;
      if (!slice || builtAt === null) {
        reason = "new";
      } else if (dirty.has(page.id)) {
        reason = "dirty";
      } else {
        const watched = watch ? watch[page.id] : null;
        const since = watched ? finiteNumber(watched.since) : null;
        const changedAt = watched ? finiteNumber(watched.changedAt) : null;
        if (since !== null) {
          if (changedAt !== null && changedAt > builtAt) reason = "changed";
          else if (since > builtAt) reason = "rewatch";
          else {
            counts.covered++;
            continue;
          }
        } else if (now - builtAt > ageLimit) {
          if (mode === "daily") {
            staleCandidates.push({ entry, page, builtAt, nodeCount: finiteNumber(slice.nodeCount) ?? 0 });
          } else {
            counts.deferred++;
          }
          continue;
        } else {
          counts.recent++;
          continue;
        }
      }
      entry.read.push({ id: page.id, name: page.name, reason });
      counts[reason]++;
    }
  }

  // Oldest first across all files. Stop at the first page that does not fit
  // rather than skipping ahead to smaller ones: skipping would let one large
  // page be passed over forever. The oldest page is always taken when the
  // budget is non-zero, even if it alone is larger than the budget.
  staleCandidates.sort((a, b) => a.builtAt - b.builtAt || a.nodeCount - b.nodeCount);
  let spent = 0;
  let open = budget > 0;
  for (const candidate of staleCandidates) {
    if (open && (spent === 0 || spent + candidate.nodeCount <= budget)) {
      candidate.entry.read.push({ id: candidate.page.id, name: candidate.page.name, reason: "stale" });
      spent += candidate.nodeCount;
      counts.stale++;
    } else {
      open = false;
      counts.deferred++;
    }
  }

  for (const entry of planned) {
    const project = (projects || []).find((p) => p.projectKey === entry.projectKey);
    entry.everyPage = entry.everyPage || entry.read.length === (project?.listed || []).length;
  }

  return {
    mode,
    projects: planned,
    counts,
    readPages: planned.reduce((sum, p) => sum + p.read.length, 0),
    staleNodes: spent,
  };
}
