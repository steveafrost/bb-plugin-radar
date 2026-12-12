// Regressions from the BB 0.52.0 / Radar 0.5.8 bug hunt. Server cases run on the fake host with
// the audit's fake gh / dt; panel cases test the pure helpers the components read.
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, deltaRow, node, setState } from "./audit/harness";
import { DEFAULT_LANES, type Lane } from "../lanes";
import { draftNumber, draftProblem, fromDraft, toDraft } from "../lane-draft";
import { summarizeLane } from "../lane-summary";
import { applyPending, createPendingOps, type PendingOp } from "../optimistic";
import { askingStale, listableIn, matchesSearch } from "../review-listed";
import type { RadarSnapshot } from "../server";

const tools = new URL("./audit/", import.meta.url).pathname;
const lane = (id: string, query: string, extra: Record<string, unknown> = {}) => ({ id, title: id, sources: ["github"], query, category: "reviews", ...extra });
const REVIEWS = lane("rev", "is:open is:pr review-requested:@me");
const TEAM = lane("team", "is:open is:pr user-review-requested:bob");
const PROJECT = { id: "proj_or", kind: "standard", gitRemoteUrl: "https://github.com/o/r.git" };
const PERSONAL = { id: "proj_personal", kind: "personal", gitRemoteUrl: null };
const DELTA = { deltaHost: "delta.example.com", deltaRepo: "acme/mono" };
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await tick(10);
  if (!done()) throw new Error("timed out waiting");
};
/** Both lanes' searches; the fake gh answers a query with the first entry whose `match` it contains. */
const searches = (rev: unknown[], team: unknown[] = []) => ({
  searches: [{ match: "review-requested:@me", nodes: rev }, { match: "user-review-requested:bob", nodes: team }],
});

type ThreadStub = (args: { threadId: string }) => unknown;
async function start(
  settings: Record<string, unknown>,
  lanes: unknown[],
  options: { kv?: Record<string, unknown>; threadsGet?: ThreadStub; spawn?: () => unknown } = {},
) {
  let spawned = 0;
  const projects = [PROJECT, PERSONAL];
  const host = createFakePluginHost({
    pluginId: "radar",
    settings: { ghPath: join(tools, "gh"), dtPath: join(tools, "dt"), ...settings } as never,
    sdk: {
      projects: { list: (args?: { includePersonal?: boolean }) => projects.filter((project) => args?.includePersonal === true || project.kind !== "personal") },
      threadSections: { list: () => [{ id: "sec_reviews", name: "Reviews" }] },
      skills: { list: () => ({ skills: [] }) },
      threads: {
        get: options.threadsGet ?? (({ threadId }: { threadId: string }) => ({ id: threadId, archivedAt: null, deletedAt: null, sectionId: "sec_reviews" })),
        update: () => ({}),
        spawn: options.spawn ?? (() => ({ id: `thr_${++spawned}` })),
      },
    } as never,
  });
  for (const [key, value] of Object.entries(options.kv ?? {})) await host.bb.storage.kv.set(key, value);
  const booted = await boot({}, lanes, { host });
  const spawnedKeys = () => booted.harness.sdk.callsTo("threads.spawn").map((args) => (args[0] as { pluginMetadata: { itemKey: string } }).pluginMetadata.itemKey);
  const rpc = <T,>(name: string, input: unknown) => booted.harness.callRpc(name, input) as Promise<T>;
  type Snap = { results: Record<string, { error: string; items: { key: string }[] }>; autoQueue: Record<string, string[]>; autoListable: Record<string, string[]> };
  const refresh = (laneId?: string) => rpc<Snap>("radar_refresh", laneId === undefined ? null : { laneId });
  const snapshot = () => rpc<Snap>("radar_snapshot", null);
  return { ...booted, spawnedKeys, rpc, refresh, snapshot };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("1. Auto Review baselines a lane only from a live read made after it was turned on", () => {
  it("a single-lane refresh of lane A does not baseline lane B from its pre-enable snapshot", async () => {
    setState(searches([node("o/r", 1)], [node("o/r", 10)]));
    const { harness, spawnedKeys, refresh } = await start({ autoReview: false }, [REVIEWS, TEAM]);
    await refresh();
    // Lane B gains a PR while Auto Review is still off; its snapshot on the board is now stale.
    setState(searches([node("o/r", 1)], [node("o/r", 11), node("o/r", 10)]));
    await harness.setSettings({ autoReview: true });
    await refresh("rev");
    // The full poll reads lane B for the first time since the enable: #11 is backlog, not an arrival.
    await refresh();
    await refresh();
    expect(spawnedKeys()).toEqual([]);
    // Both lanes are baselined now: a PR that appears later is reviewed.
    setState(searches([node("o/r", 1)], [node("o/r", 12), node("o/r", 11), node("o/r", 10)]));
    await refresh();
    expect(spawnedKeys()).toEqual(["github:o/r#12"]);
    await harness.dispose();
  });

  it("Review listed PRs on lane A does not baseline lane B either", async () => {
    setState(searches([node("o/r", 1)], [node("o/r", 10)]));
    const { harness, spawnedKeys, refresh, rpc } = await start({ autoReview: false }, [REVIEWS, TEAM]);
    await refresh();
    setState(searches([node("o/r", 1)], [node("o/r", 11), node("o/r", 10)]));
    await harness.setSettings({ autoReview: true });
    await rpc("radar_auto_review_queue", { laneId: "rev" });
    expect(spawnedKeys()).toEqual(["github:o/r#1"]);
    await refresh();
    await refresh();
    expect(spawnedKeys()).toEqual(["github:o/r#1"]);
    await harness.dispose();
  });

  it("one lane: Review listed PRs on a pre-enable snapshot does not make the backlog look new", async () => {
    setState(searches([node("o/r", 1)]));
    const { harness, spawnedKeys, refresh, rpc } = await start({ autoReview: false }, [REVIEWS]);
    await refresh();
    // #2 was requested before Auto Review came on, but the board has not read it yet.
    setState(searches([node("o/r", 2), node("o/r", 1)]));
    await harness.setSettings({ autoReview: true });
    await rpc("radar_auto_review_queue", { laneId: "rev", keys: ["github:o/r#1"] });
    expect(spawnedKeys()).toEqual(["github:o/r#1"]);
    await refresh();
    await refresh();
    expect(spawnedKeys()).toEqual(["github:o/r#1"]);
    setState(searches([node("o/r", 3), node("o/r", 2), node("o/r", 1)]));
    await refresh();
    expect(spawnedKeys()).toEqual(["github:o/r#1", "github:o/r#3"]);
    await harness.dispose();
  });
});

describe("2. a review lane with no live source is not a full read", () => {
  it("a Delta-only lane with Delta not set up does not prune auto_review_seen", async () => {
    const deltaOnly = lane("d", "is:open is:pr review-requested:@me", { sources: ["delta"] });
    setState({ deltaItems: [deltaRow(6), deltaRow(5)] });
    const first = await start({ autoReview: true, ...DELTA }, [deltaOnly]);
    await first.refresh();
    // #6 leaves the lane; both keys are old enough to be forgotten once absent after a full read.
    setState({ deltaItems: [deltaRow(5)] });
    await first.refresh();
    const seenKeys = (bb: typeof first.bb) => (bb.storage.database().prepare("SELECT key FROM auto_review_seen ORDER BY key").all() as { key: string }[]).map((row) => row.key);
    expect(seenKeys(first.bb)).toEqual(["delta:acme/mono#5", "delta:acme/mono#6"]);
    first.bb.storage.database().prepare("UPDATE auto_review_seen SET at = ?").run(new Date(Date.now() - 400 * 86_400_000).toISOString());
    const { default: plugin } = await import("../server");
    const next = await first.harness.reload(plugin);
    // Delta is switched off: the lane has no live source, so nothing was read at all.
    // After the first boot settings live in Radar's own storage, not in bb.settings.
    await next.harness.callRpc("radar_settings_set", { deltaHost: "", deltaRepo: "" });
    await next.harness.callRpc("radar_refresh", null);
    await next.harness.callRpc("radar_refresh", null);
    expect(seenKeys(next.bb)).toEqual(["delta:acme/mono#5", "delta:acme/mono#6"]);
    expect(next.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
    await next.harness.dispose();
  });
});

describe("3 + 10. review-link prune: bounded, and finished before unload", () => {
  const links = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`github:o/r#${i + 1}`, { threadId: `thr_${i + 1}`, at: "2026-12-01T00:00:00.000Z" }]));

  it("reads at most 3 threads at a time for 20 linked reviews, in the prune and in the backfill", async () => {
    setState(searches([node("o/r", 1)]));
    let running = 0;
    let most = 0;
    const { harness } = await start({}, [REVIEWS], {
      kv: { reviews: links(20) },
      threadsGet: async ({ threadId }) => {
        most = Math.max(most, ++running);
        await tick(5);
        running--;
        return { id: threadId, archivedAt: null, deletedAt: null, sectionId: "sec_reviews" };
      },
    });
    const service = harness.runService("poll");
    // 20 reads for the prune, then 20 for the one-time section backfill.
    await until(() => harness.sdk.callsTo("threads.get").length === 40);
    expect(most).toBeLessThanOrEqual(3);
    expect(most).toBeGreaterThan(1);
    service.controller.abort();
    await service.done;
    await harness.dispose();
  });

  it("unload waits for a running prune, which then writes nothing", async () => {
    setState(searches([node("o/r", 1)]));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { bb, harness } = await start({}, [REVIEWS], {
      kv: { reviews: links(1) },
      // Archived: before the fix the prune dropped the link with a kv write, after the unload.
      threadsGet: async ({ threadId }) => {
        await held;
        return { id: threadId, archivedAt: 1, deletedAt: null };
      },
    });
    const writes: string[] = [];
    let unloading = false;
    const kv = bb.storage.kv;
    const set = kv.set.bind(kv);
    kv.set = ((key: string, value: unknown) => {
      if (unloading) writes.push(key);
      return set(key, value as never);
    }) as typeof kv.set;
    const service = harness.runService("poll");
    await until(() => harness.sdk.callsTo("threads.get").length === 1);
    unloading = true;
    let unloaded = false;
    const disposing = harness.dispose().then(() => { unloaded = true; });
    await tick(60);
    // The hook is still waiting for the prune (it was not tracked before: unload returned at once).
    expect(unloaded).toBe(false);
    release!();
    await disposing;
    await service.done;
    await tick(20);
    expect(writes).toEqual([]);
  });

  it("unload waits for a refresh that is inside the Auto Review cycle", async () => {
    setState(searches([node("o/r", 1)]));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let spawning = false;
    const { harness, refresh } = await start({ autoReview: true }, [REVIEWS], {
      spawn: async () => {
        spawning = true;
        await held;
        return { id: "thr_1" };
      },
    });
    await refresh();
    setState(searches([node("o/r", 2), node("o/r", 1)]));
    const refreshing = refresh().then(() => "ok", () => "failed");
    await until(() => spawning);
    let unloaded = false;
    const disposing = harness.dispose().then(() => { unloaded = true; });
    await tick(60);
    expect(unloaded).toBe(false);
    release!();
    await disposing;
    // The refresh ended inside the hook, before the database closed: nothing is left to reject later.
    await refreshing;
    await tick(20);
  });
});

describe("4. a deleted Slack thread does not poison its item", () => {
  it("drops the dead thread, still reads and summarizes its sibling, and records the check", async () => {
    process.env.RADAR_TEST_AI_KEY = "k";
    const reads: string[] = [];
    const reply = (text: string, isError = false) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } }), { headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      if (String(url).includes("/v1/chat/completions")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ changed: true, summary: "Agreed to ship on Friday." }) } }] }), { headers: { "content-type": "application/json" } });
      }
      const { name, arguments: args } = (JSON.parse(init.body) as { params: { name: string; arguments: { ts?: string; format?: string } } }).params;
      if (name === "slack_search_public") return reply("No results found.");
      reads.push(`${args.ts}:${args.format ?? "concise"}`);
      if (args.ts === "1787000002.000000") return reply(JSON.stringify({ ok: false, error: "thread_not_found" }));
      if (args.format === "json") {
        return reply(JSON.stringify({ ok: true, messages: [{ ts: "1787000001.000000", user_name: "Ada", text: "Can this ship?", reply_count: 1 }, { ts: "1787000001.500000", user: "U2", text: "Friday." }] }));
      }
      return reply("Ada: Can this ship?\nGrace: Friday.");
    });
    setState(searches([node("o/r", 1)]));
    const { bb, harness, refresh, rpc } = await start(
      { slackMcpUrl: "https://slack.example.com/mcp", slackTokenCommand: "echo token", aiBaseUrl: "https://ai.example.com", aiKeyEnv: "RADAR_TEST_AI_KEY", aiModel: "m" },
      [REVIEWS],
    );
    await refresh();
    const key = "github:o/r#1";
    const db = bb.storage.database();
    const insert = db.prepare("INSERT INTO slack_threads (issue_key, channel_id, thread_ts, channel_name, permalink, latest_ts, synced_ts) VALUES (?, ?, ?, ?, ?, '', '')");
    // Newest first: the dead thread is read before the live one.
    insert.run(key, "C1", "1787000002.000000", "gone", "https://acme.slack.com/archives/C1/p1787000002000000");
    insert.run(key, "C2", "1787000001.000000", "team-dev", "https://acme.slack.com/archives/C2/p1787000001000000");

    const view = await rpc<{ checkedAt: string; summaryError: string; threads: { id: string; summary: string; author: string }[] }>("radar_slack_check", { key });
    expect(reads).toEqual(["1787000002.000000:json", "1787000001.000000:json", "1787000001.000000:concise"]);
    expect((db.prepare("SELECT thread_ts FROM slack_threads WHERE issue_key = ?").all(key) as { thread_ts: string }[]).map((row) => row.thread_ts)).toEqual(["1787000001.000000"]);
    expect(view.threads).toEqual([expect.objectContaining({ id: "C2:1787000001.000000", author: "Ada", summary: "Agreed to ship on Friday." })]);
    expect(view.summaryError).toBe("");
    expect(view.checkedAt).not.toBe("");
    expect(db.prepare("SELECT checked_at FROM slack_issues WHERE issue_key = ?").get(key)).toEqual({ checked_at: view.checkedAt });
    await harness.dispose();
    delete process.env.RADAR_TEST_AI_KEY;
  }, 30_000);
});

describe("5. optimistic ops survive a superseded answer", () => {
  const item = (key: string) => ({ key, kind: "pr", repo: "acme/web", number: 1, isNew: true }) as never;
  const board = (keys: string[]): RadarSnapshot =>
    ({ lanes: [{ id: "mine", category: "prs" }], results: { mine: { items: keys.map(item) } }, scope: { focus: [], hidden: [] }, hiddenCount: 0 }) as unknown as RadarSnapshot;
  const shown = (snapshot: RadarSnapshot, ops: ReturnType<typeof createPendingOps>) => applyPending(snapshot, ops.list()).results.mine!.items.map((entry) => entry.key);
  const hide = (key: string): PendingOp => ({ kind: "hide", key });

  it("two back-to-back hides: the first stays hidden until the second's snapshot lands", () => {
    const ops = createPendingOps();
    const [a, b] = [hide("a"), hide("b")];
    ops.add(a, 1);
    ops.add(b, 2);
    const stale = board(["a", "b", "c"]);
    expect(shown(stale, ops)).toEqual(["c"]);
    // The first answer arrives but request 2 is newer: it is discarded, and no re-read is needed.
    expect(ops.succeeded(a, 2)).toBe(false);
    expect(shown(stale, ops)).toEqual(["c"]);
    // The second answer is shown: both ops are covered by it.
    expect(ops.succeeded(b, 2)).toBe(false);
    ops.applied(2);
    expect(ops.size).toBe(0);
    expect(shown(board(["c"]), ops)).toEqual(["c"]);
  });

  it("a radar-changed refetch that overlaps a hide does not bring the item back", () => {
    const ops = createPendingOps();
    const a = hide("a");
    ops.add(a, 1);
    // The refetch (request 2) answers first, from before the hide: the op is still out, so it stays.
    ops.applied(2);
    expect(shown(board(["a", "c"]), ops)).toEqual(["c"]);
    // The hide then succeeds, superseded, and nothing newer is on its way: read the board again.
    expect(ops.succeeded(a, 2)).toBe(true);
    expect(shown(board(["a", "c"]), ops)).toEqual(["c"]);
    ops.applied(3);
    expect(ops.size).toBe(0);
  });

  it("a failed op reverts at once, and asks for a re-read when a superseded op still waits", () => {
    const ops = createPendingOps();
    const [a, b] = [hide("a"), hide("b")];
    ops.add(a, 1);
    expect(ops.failed(a)).toBe(false);
    expect(shown(board(["a", "c"]), ops)).toEqual(["a", "c"]);

    ops.add(a, 3);
    ops.add(b, 4);
    expect(ops.succeeded(a, 4)).toBe(false);
    // b fails: it comes back, a stays hidden, and only a re-read can settle a.
    expect(ops.failed(b)).toBe(true);
    expect(shown(board(["a", "b", "c"]), ops)).toEqual(["b", "c"]);
    ops.applied(5);
    expect(ops.size).toBe(0);
  });

  it("an op is not dropped by a snapshot older than its own request", () => {
    const ops = createPendingOps();
    const a = hide("a");
    ops.add(a, 5);
    expect(ops.succeeded(a, 6)).toBe(false);
    ops.applied(4);
    expect(ops.size).toBe(1);
    ops.applied(6);
    expect(ops.size).toBe(0);
  });
});

describe("6. the review composer remembers the personal project", () => {
  it("offers proj_personal again after a review was started there, and never guesses it", async () => {
    setState(searches([node("o/r", 1), node("x/y", 2)]));
    const { harness, refresh, rpc } = await start({}, [REVIEWS]);
    await refresh();
    const context = (key: string) => rpc<{ defaultProjectId: string | null }>("radar_review_context", { key });
    // Before any choice: the project whose remote matches; none for an unknown repo.
    expect((await context("github:o/r#1")).defaultProjectId).toBe("proj_or");
    expect((await context("github:x/y#2")).defaultProjectId).toBeNull();
    await rpc("radar_review_start", { key: "github:o/r#1", request: { projectId: "proj_personal", environment: { type: "host", workspace: { type: "personal" } }, prompt: "Review it" } });
    expect((await context("github:o/r#1")).defaultProjectId).toBe("proj_personal");
    expect((await context("github:x/y#2")).defaultProjectId).toBeNull();
    await harness.dispose();
  });
});

describe("7. editing, deleting and resetting lanes drops what belonged to the old lane", () => {
  it("an edited lane whose first fetch fails shows the error without the old query's rows", async () => {
    setState(searches([node("o/r", 1), node("o/r", 2)]));
    const { harness, refresh, rpc, snapshot } = await start({}, [REVIEWS]);
    expect((await refresh()).results.rev!.items).toHaveLength(2);
    setState({ searchFail: true });
    await rpc("radar_lane_upsert", { lane: { ...REVIEWS, query: "is:open is:pr review-requested:@me label:new" } });
    await refresh("rev");
    const result = (await snapshot()).results.rev!;
    expect(result.items).toEqual([]);
    expect(result.error).not.toBe("");
    await harness.dispose();
  });

  it("a query edit and a delete clear the lane's queue and baseline", async () => {
    const five = [1, 2, 3, 4, 5].map((n) => node("o/r", n));
    setState(searches(five, five));
    const { bb, harness, refresh, rpc, spawnedKeys } = await start({ autoReview: true }, [REVIEWS, TEAM]);
    await refresh();
    const stored = async () => ({
      queue: Object.keys(((await bb.storage.kv.get("autoReviewQueue")) ?? {}) as object),
      baselines: Object.keys(((await bb.storage.kv.get("autoReviewBaselines")) ?? {}) as object).sort(),
    });
    expect((await stored()).baselines).toEqual(["rev", "team"]);
    // Three start, two stay queued for lane rev.
    await rpc("radar_auto_review_queue", { laneId: "rev" });
    expect(await stored()).toEqual({ queue: ["rev"], baselines: ["rev", "team"] });
    expect(spawnedKeys()).toHaveLength(3);

    // The edit: the two queued keys must not start under the new query.
    setState(searches([], five));
    const edited = await rpc<{ autoQueue: Record<string, string[]> }>("radar_lane_upsert", { lane: { ...REVIEWS, query: "is:open is:pr review-requested:@me label:new" } });
    expect(edited.autoQueue).toEqual({});
    await tick(20);
    expect(await stored()).toEqual({ queue: [], baselines: ["team"] });

    const removed = await rpc<{ autoQueue: Record<string, string[]> }>("radar_lane_delete", { laneId: "team" });
    expect(removed.autoQueue).toEqual({});
    await tick(20);
    expect((await stored()).baselines).not.toContain("team");
    await refresh();
    expect(spawnedKeys()).toHaveLength(3);
    await harness.dispose();
  });

  it("a reset clears results, queue and baselines", async () => {
    const five = [1, 2, 3, 4, 5].map((n) => node("o/r", n));
    setState(searches(five));
    const custom = lane("custom", "is:open is:pr review-requested:@me");
    const { bb, harness, refresh, rpc } = await start({ autoReview: true }, [custom]);
    await refresh();
    await rpc("radar_auto_review_queue", { laneId: "custom" });
    expect(Object.keys((await bb.storage.kv.get("autoReviewQueue")) as object)).toEqual(["custom"]);
    const snap = await rpc<{ autoQueue: Record<string, string[]>; results: Record<string, unknown> }>("radar_lanes_reset", null);
    expect(snap.autoQueue).toEqual({});
    expect(snap.results.custom).toBeUndefined();
    await tick(20);
    expect(await bb.storage.kv.get("autoReviewQueue")).toEqual({});
    // Only lanes the reset's own refresh read can be baselined again; the old lane is gone.
    expect(Object.keys(((await bb.storage.kv.get("autoReviewBaselines")) ?? {}) as object)).not.toContain("custom");
    await refresh();
    await harness.dispose();
  });
});

describe("8. text in the lane editor's number fields", () => {
  const base = toDraft(DEFAULT_LANES.find((entry) => entry.id === "reviews") as Lane);

  it("fromDraft never yields null for a number field", () => {
    for (const text of ["14d", "abc", "1e3", "-5", "1.5", " "]) {
      const out = fromDraft({ ...base, updatedWithinDays: text, limit: text });
      expect(out.limit).toBeUndefined();
      expect(out.filter?.updatedWithinDays).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain("null");
    }
    const ok = fromDraft({ ...base, updatedWithinDays: " 14 ", limit: "50" });
    expect(ok.limit).toBe(50);
    expect(ok.filter?.updatedWithinDays).toBe(14);
    expect(draftNumber("")).toBeUndefined();
  });

  it("the editor names the bad field instead of saving", () => {
    expect(draftProblem(base)).toBe("");
    expect(draftProblem({ ...base, updatedWithinDays: "14", limit: "100" })).toBe("");
    expect(draftProblem({ ...base, updatedWithinDays: "14d" })).toBe("Updated within days must be a whole number from 1 to 365.");
    expect(draftProblem({ ...base, updatedWithinDays: "0" })).toBe("Updated within days must be a whole number from 1 to 365.");
    expect(draftProblem({ ...base, limit: "abc" })).toBe("Limit must be a whole number from 1 to 100.");
    expect(draftProblem({ ...base, limit: "101" })).toBe("Limit must be a whole number from 1 to 100.");
  });

  it("the summary never prints a non-number window", () => {
    expect(summarizeLane(fromDraft({ ...base, updatedWithinDays: "14d" }))).not.toMatch(/updated in/);
    expect(summarizeLane({ ...fromDraft(base), filter: { updatedWithinDays: null as never } })).not.toMatch(/null|updated in/);
    expect(summarizeLane({ ...fromDraft(base), filter: { updatedWithinDays: Number.NaN } })).not.toMatch(/NaN|updated in/);
    expect(summarizeLane(fromDraft({ ...base, updatedWithinDays: "14" }))).toMatch(/updated in 14d$/);
  });
});

describe("9 + 11. Review listed PRs follows what the lane shows", () => {
  const row = (number: number, title: string) => ({ key: `github:o/r#${number}`, title, repo: "o/r", number, author: "ada", labels: ["bug"] });
  const rows = [row(1, "Fix login"), row(2, "Add widgets"), row(3, "Fix logout")];
  const listable = rows.map((entry) => entry.key);

  it("counts and queues only the PRs that match the search box", () => {
    const visible = (query: string) => listableIn(listable, rows.filter((entry) => matchesSearch(entry, query)));
    expect(visible("")).toBe(listable);
    expect(visible("fix")).toEqual(["github:o/r#1", "github:o/r#3"]);
    expect(visible("widgets")).toEqual(["github:o/r#2"]);
    expect(visible("ada")).toEqual(listable);
    expect(visible("nothing")).toEqual([]);
    expect(listableIn(undefined, rows)).toEqual([]);
  });

  it("the confirm closes when Auto Review goes off or nothing is left, but not while it starts", () => {
    const open = { keys: ["github:o/r#1"], busy: false };
    expect(askingStale(null, true, 3)).toBe(false);
    expect(askingStale(open, true, 3)).toBe(false);
    expect(askingStale(open, false, 3)).toBe(true);
    expect(askingStale(open, true, 0)).toBe(true);
    expect(askingStale({ ...open, busy: true }, false, 0)).toBe(false);
  });
});
