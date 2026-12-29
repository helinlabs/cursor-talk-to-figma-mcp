// Locks which pages a background index job is allowed to read.
//
// Why this exists: on 2026-12-29 the 04:00 index job on macmini-1 (16 GB RAM,
// 12 Figma files, 135 pages) took the Figma app from 33 GB to 51 GB and swap
// from 23 GB to 40 GB; a Jetsam followed at 04:36 and a watchdog panic at
// 05:36. After the reboot the relay's startup job read every page again
// (22 GB -> 44 GB). Reading a page loads it into the Figma window, and Figma
// has no unload — so the job that kept search fresh was also what filled the
// machine, once a day and once more on every relay restart.
//
// The fix is a policy, and a policy that quietly drifts back to "read
// everything" would look fine until the next panic. This pins it:
//   - a relay start never reads a page just because its slice is old
//   - the daily job reads old unwatched pages only within a node budget,
//     oldest first, without starving a page larger than the budget
//   - a page is skipped as current only on evidence (watched without a gap,
//     no change seen) — never because the plugin could not say
import assert from "node:assert/strict";
import {
  INDEX_REFRESH_DEFAULTS,
  newestSlicePerPage,
  parseRefreshSetting,
  planIndexRefresh,
  pruneIndexPages,
} from "../src/shared/index-refresh-policy.mjs";

const DAY = 24 * 3600_000;
const now = 100 * DAY;
const page = (id) => ({ id, name: `page ${id}` });
const slice = (pageId, ageDays, nodeCount = 1000) => ({ pageId, builtAt: now - ageDays * DAY, nodeCount });
const reasons = (plan, projectKey) =>
  Object.fromEntries(plan.projects.find((p) => p.projectKey === projectKey).read.map((r) => [r.id, r.reason]));
const plan = (mode, projects, extra = {}) =>
  planIndexRefresh({ mode, now, projects, maxAgeMs: 7 * DAY, staleNodeBudget: 5000, ...extra });

// --- the regression itself: everything is on disk, nothing changed ----------
{
  const projects = [{
    projectKey: "GW",
    listed: [page("1"), page("2"), page("3")],
    disk: [slice("1", 0.9), slice("2", 0.9), slice("3", 0.9)],
    dirty: [],
    watch: null, // an older plugin build: it cannot say what it watches
  }];
  for (const mode of ["startup", "daily"]) {
    const result = plan(mode, projects);
    assert.equal(result.readPages, 0, `${mode}: a day-old index must not be read again`);
    assert.equal(result.counts.recent, 3);
    assert.equal(result.projects[0].everyPage, false, "a job that read nothing is not an every-page build");
  }
  const full = plan("full", projects);
  assert.equal(full.readPages, 3, "a manual rebuild still reads every page");
  assert.equal(full.projects[0].everyPage, true);
}

// --- reasons that are always read -------------------------------------------
{
  const built = now - 2 * DAY;
  const projects = [{
    projectKey: "P",
    listed: ["new", "dirty", "changed", "rewatch", "covered", "undated", "recent"].map(page),
    disk: [
      { pageId: "dirty", builtAt: built, nodeCount: 10 },
      { pageId: "changed", builtAt: built, nodeCount: 10 },
      { pageId: "rewatch", builtAt: built, nodeCount: 10 },
      { pageId: "covered", builtAt: built, nodeCount: 10 },
      { pageId: "undated", nodeCount: 10 },
      { pageId: "recent", builtAt: built, nodeCount: 10 },
    ],
    dirty: ["dirty"],
    watch: {
      changed: { since: built, changedAt: built + 1 },
      rewatch: { since: built + 5, changedAt: null },
      covered: { since: built, changedAt: built - 1 },
    },
  }];
  for (const mode of ["startup", "daily"]) {
    const result = plan(mode, projects);
    assert.deepEqual(reasons(result, "P"), {
      new: "new",
      dirty: "dirty",
      changed: "changed",
      rewatch: "rewatch",
      undated: "new",
    }, mode);
    assert.equal(result.counts.covered, 1);
    assert.equal(result.counts.recent, 1);
  }
}

// A watched page is current no matter how old its slice is: age is only a
// stand-in for evidence, and here there is evidence.
{
  const result = plan("daily", [{
    projectKey: "P",
    listed: [page("old")],
    disk: [slice("old", 90)],
    dirty: [],
    watch: { old: { since: now - 90 * DAY, changedAt: null } },
  }]);
  assert.equal(result.readPages, 0);
  assert.equal(result.counts.covered, 1);
}

// --- old, unwatched pages: daily only, budgeted, oldest first ---------------
{
  const projects = [
    { projectKey: "A", listed: [page("a1"), page("a2")], disk: [slice("a1", 10, 3000), slice("a2", 30, 3000)], dirty: [], watch: {} },
    { projectKey: "B", listed: [page("b1"), page("b2")], disk: [slice("b1", 20, 3000), slice("b2", 3, 3000)], dirty: [], watch: null },
  ];
  const startup = plan("startup", projects);
  assert.equal(startup.readPages, 0, "a relay start never reads a page for being old");
  assert.equal(startup.counts.deferred, 3);

  const daily = plan("daily", projects);
  // 30d, 20d, 10d are stale; budget 5000 fits one 3000-node page, so the
  // oldest goes and the rest wait for later runs.
  assert.deepEqual(reasons(daily, "A"), { a2: "stale" });
  assert.deepEqual(reasons(daily, "B"), {});
  assert.equal(daily.staleNodes, 3000);
  assert.equal(daily.counts.deferred, 2);
  assert.equal(daily.counts.recent, 1);

  const roomy = plan("daily", projects, { staleNodeBudget: 6000 });
  assert.deepEqual(reasons(roomy, "A"), { a2: "stale" });
  assert.deepEqual(reasons(roomy, "B"), { b1: "stale" }, "second oldest is next, across projects");

  const off = plan("daily", projects, { staleNodeBudget: 0 });
  assert.equal(off.readPages, 0, "budget 0 turns the rotation off");
  assert.equal(off.counts.deferred, 3);
}

// A page larger than the whole budget must still get its turn (alone), and a
// smaller, younger page must not jump the queue past it.
{
  const projects = [{
    projectKey: "Big",
    listed: [page("huge"), page("small")],
    disk: [slice("huge", 40, 90_000), slice("small", 20, 10)],
    dirty: [],
    watch: null,
  }];
  const first = plan("daily", projects);
  assert.deepEqual(reasons(first, "Big"), { huge: "stale" });
  const second = plan("daily", [{ ...projects[0], disk: [slice("huge", 0, 90_000), slice("small", 21, 10)] }]);
  assert.deepEqual(reasons(second, "Big"), { small: "stale" });
}

// Mandatory reads are not charged to the stale budget: they are already
// loaded (dirty/changed/rewatch) or cannot be avoided (new).
{
  const result = plan("daily", [{
    projectKey: "P",
    listed: [page("n1"), page("n2"), page("old")],
    disk: [slice("old", 30, 4000)],
    dirty: [],
    watch: null,
  }]);
  assert.deepEqual(reasons(result, "P"), { n1: "new", n2: "new", old: "stale" });
}

// A project whose every page has a reason is an every-page build (the caller
// uses that to decide whether the all-pages keyword harvest is free).
{
  const result = plan("startup", [{ projectKey: "Fresh", listed: [page("1"), page("2")], disk: [], dirty: [], watch: null }]);
  assert.equal(result.projects[0].everyPage, true);
}

// --- duplicates and deleted pages -------------------------------------------
{
  const older = { pageId: "1", builtAt: 10, nodeCount: 1 };
  const newer = { pageId: "1", builtAt: 20, nodeCount: 2 };
  const gone = { pageId: "gone", builtAt: 20, nodeCount: 3 };
  const kept = { pageId: "2", builtAt: 5, nodeCount: 4 };
  assert.equal(newestSlicePerPage([older, newer]).get("1"), newer);
  assert.deepEqual(pruneIndexPages([older, kept, newer, gone], ["1", "2"]), [kept, newer]);
  const clean = [newer, kept];
  assert.equal(pruneIndexPages(clean, ["1", "2", "3"]), clean, "nothing to drop: same array, so no rewrite");
  // The planner judges a page by its newest slice, not by a stale duplicate.
  const result = plan("daily", [{
    projectKey: "Dup",
    listed: [page("1")],
    disk: [slice("1", 30), slice("1", 1)],
    dirty: [],
    watch: null,
  }]);
  assert.equal(result.readPages, 0);
}

// --- settings ---------------------------------------------------------------
assert.equal(parseRefreshSetting(undefined, 7), 7);
assert.equal(parseRefreshSetting("", 7), 7);
assert.equal(parseRefreshSetting("abc", 7), 7);
assert.equal(parseRefreshSetting("-1", 7), 7);
assert.equal(parseRefreshSetting("3", 7), 3);
assert.equal(parseRefreshSetting("0", 7), 7, "a zero max age would mean read everything daily");
assert.equal(parseRefreshSetting("0", 7, { allowZero: true }), 0);
assert.ok(INDEX_REFRESH_DEFAULTS.maxAgeMs >= DAY, "default max age under a day brings the daily full read back");

process.stdout.write("index refresh policy passed\n");
