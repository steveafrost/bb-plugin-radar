import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, calls, clearCalls, deltaRow, node, setState } from "./harness";

const lane = (id: string, query: string, extra: Record<string, unknown> = {}) => ({ id, title: id, sources: ["github"], query, category: "all", ...extra });
const DELTA = { deltaHost: "delta.example.com", deltaRepo: "acme/mono" };
type Bb = Awaited<ReturnType<typeof boot>>["bb"];
const db = (bb: Bb) => bb.storage.database();
// Tracked mention candidates (SQLite since 0.4.10).
async function trackedKeys(bb: Bb): Promise<Record<string, unknown>> {
  const rows = db(bb).prepare("SELECT key, candidate FROM mention_candidates").all() as { key: string; candidate: string }[];
  return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.candidate)]));
}
const here = new URL("./", import.meta.url).pathname;
/** Boots Radar on a fresh fake host whose database is a copy of `file` (a restart). */
async function restartOn(file: string, settings: Record<string, unknown>, lanes: unknown, kv: Record<string, unknown> = {}) {
  const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
  const host = createFakePluginHost({ pluginId: "radar", settings: { ghPath: join(here, "gh"), dtPath: join(here, "dt"), ...settings } as never });
  for (const [key, value] of Object.entries(kv)) await host.bb.storage.kv.set(key, value);
  const handle = host.bb.storage.database();
  const target = handle.name;
  handle.close();
  copyFileSync(file, target);
  return boot({}, lanes, { host });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("audit: integration", () => {
  it("smoke: refresh + status", async () => {
    setState({ searches: [{ match: "alpha", nodes: [node("o/r", 1), node("o/r", 2)] }] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    expect((await harness.runCli(["refresh"])).exitCode).toBe(0);
    expect((await harness.runCli(["status"])).stdout).toContain("2  a [a]");
    await harness.dispose();
  });

  it("F1 a large results cache is kept in SQLite and shown again after a restart", async () => {
    const labels = { nodes: ["//areas/platform/payments", "Slice: billing", "ZoneID: 12", "#gsd:1234", "needs-review"].map((name) => ({ name })) };
    const searches = Array.from({ length: 7 }, (_, l) => ({
      match: `lane${l}`,
      nodes: Array.from({ length: 100 }, (_, i) => node(`shop/repo${l}`, l * 1000 + i + 1, { title: `Some realistic pull request title number ${i} touching payments`, labels })),
    }));
    setState({ searches });
    const lanes = searches.map((s, l) => lane(`l${l}`, `is:open ${s.match}`, { limit: 100 }));
    const { bb, harness } = await boot({ maxAgeDays: 0 }, lanes);
    expect((await harness.runCli(["refresh"])).exitCode).toBe(0);
    expect((await harness.runCli(["status"])).stdout).toContain("100  l6");
    expect(await bb.storage.kv.get("resultsCache")).toBeUndefined();
    expect(harness.logEntries.some((e) => /results cache write failed/.test(e.message))).toBe(false);
    const fetchedAt = ((await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string }).fetchedAt;
    // Restart: a fresh host on a copy of the same database, with every host call failing.
    const file = join(mkdtempSync(join(tmpdir(), "radar-restart-")), "data.db");
    await db(bb).backup(file);
    await harness.dispose();
    setState({ searches: [] });
    const second = await restartOn(file, { maxAgeDays: 0 }, lanes);
    const snap = (await second.harness.callRpc("radar_snapshot", null)) as { fetchedAt: string; results: Record<string, { items: unknown[] }> };
    expect(snap.fetchedAt).toBe(fetchedAt);
    expect(lanes.map((l) => snap.results[l.id]?.items.length)).toEqual([100, 100, 100, 100, 100, 100, 100]);
    await second.harness.dispose();
  });

  it("F1b a kv resultsCache moves to SQLite on load", async () => {
    const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
    const host = createFakePluginHost({ pluginId: "radar", settings: { ghPath: join(here, "gh"), dtPath: join(here, "dt") } as never });
    const a = lane("a", "is:open alpha");
    const { laneQueryKey } = await import("../../lanes");
    const result = { laneId: "a", items: [{ key: "github:o/r#1", source: "github", kind: "pr", repo: "o/r", number: 1, title: "t", url: "https://github.com/o/r/pull/1", author: "x", draft: false, state: "OPEN", labels: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", isNew: false }], fetched: 1, error: "", fetchedAt: "2026-01-01T00:00:00Z", loading: false };
    await host.bb.storage.kv.set("resultsCache", { fetchedAt: "2026-01-01T00:00:01Z", lanes: { a: { queryKey: laneQueryKey(a as never), result } } });
    setState({ searches: [] });
    const { bb, harness } = await boot({}, [a], { host });
    expect(await bb.storage.kv.get("resultsCache")).toBeUndefined();
    const snap = (await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string; results: Record<string, { items: unknown[] }> };
    expect(snap.fetchedAt).toBe("2026-01-01T00:00:01Z");
    expect(snap.results.a!.items).toHaveLength(1);
    expect((db(bb).prepare("SELECT COUNT(*) AS n FROM results_cache").get() as { n: number }).n).toBe(1);
    await harness.dispose();
  });

  it("F2 marking seen during a one-host outage does not re-badge that host's items when it recovers", async () => {
    const gh = [node("o/r", 1), node("o/r", 2)];
    const delta = [deltaRow(11), deltaRow(12), deltaRow(13)];
    setState({ searches: [{ match: "mine", nodes: gh }], deltaItems: delta });
    const { harness } = await boot(DELTA, [{ ...lane("m", "is:open mine"), sources: ["delta", "github"] }]);
    await harness.runCli(["refresh"]);
    expect(JSON.parse((await harness.runCli(["list", "--new", "--json"])).stdout)).toHaveLength(0); // seeded, nothing new
    setState({ searches: [{ match: "mine", nodes: gh }], deltaItems: delta, deltaFail: true });
    await harness.runCli(["refresh"]);
    expect((await harness.runCli(["status"])).stdout).toMatch(/ERROR: Delta/);
    await harness.runCli(["seen"]); // user clears the badge during the Delta blip
    setState({ searches: [{ match: "mine", nodes: gh }], deltaItems: delta });
    await harness.runCli(["refresh"]);
    const fresh = JSON.parse((await harness.runCli(["list", "--new", "--json"])).stdout) as { key: string }[];
    expect(fresh).toEqual([]);
    const badge = await (await harness.fetchHttp("GET", "/badge")).json();
    expect(badge.new).toBe(0);
    await harness.dispose();
  });

  it("F2b carried seen keys are capped at 4 x the lane limit", async () => {
    setState({ searches: [{ match: "cap", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({}, [lane("c", "is:open cap", { limit: 2 })]);
    await harness.runCli(["refresh"]);
    const old = Array.from({ length: 20 }, (_, i) => `github:o/r#${100 + i}`);
    await bb.storage.kv.set("seen", { c: [...old, "github:o/r#1"] });
    // Reload the seen map through a lane edit-free path: a second boot on a copy of the store.
    const file = join(mkdtempSync(join(tmpdir(), "radar-restart-")), "data.db");
    await db(bb).backup(file);
    const seenValue = await bb.storage.kv.get("seen");
    await harness.dispose();
    const second = await restartOn(file, {}, [lane("c", "is:open cap", { limit: 2 })], { seen: seenValue });
    await second.harness.runCli(["refresh"]);
    await second.harness.runCli(["seen", "c"]);
    const stored = (await second.bb.storage.kv.get("seen")) as Record<string, string[]>;
    expect(stored.c).toEqual([...old.slice(-8), "github:o/r#1"]);
    await second.harness.dispose();
  });

  it("F3 mention candidates come only from the current Mentions lane; unchanged items are not re-scanned", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ searches: [{ match: "mentions:@me", nodes: [1, 2, 3, 4, 5].map((n) => node("o/r", n)) }] });
    const { bb, harness } = await boot({}, [ml, lane("other", "is:open other")]);
    const scanned = () => [...new Set(calls().filter((c) => c.argv[0] === "api" && c.argv[1] === "--method").map((c) => c.argv[3]!.match(/issues\/(\d+)$/)?.[1]).filter(Boolean))].sort();
    await harness.runCli(["refresh"]);
    expect(scanned()).toEqual(["1", "2", "3", "4", "5"]);
    // Nothing moved: no item is scanned again.
    clearCalls();
    await harness.runCli(["refresh"]);
    expect(scanned()).toEqual([]);
    // The lane now returns a single, different item: only it is scanned. The others left the
    // lane but stay tracked (for 30 days), so their acknowledgements survive a return.
    setState({ searches: [{ match: "mentions:@me", nodes: [node("o/r", 6)] }] });
    clearCalls();
    await harness.runCli(["refresh"]);
    expect(scanned()).toEqual(["6"]);
    expect(Object.keys(await trackedKeys(bb)).sort()).toEqual([1, 2, 3, 4, 5, 6].map((n) => `github:o/r#${n}`));
    // Over 30 days out of the lane: pruned on the next clean read.
    for (const n of [1, 2, 3, 4, 5]) {
      const key = `github:o/r#${n}`;
      const row = (await trackedKeys(bb))[key] as Record<string, unknown>;
      db(bb).prepare("UPDATE mention_candidates SET candidate = ? WHERE key = ?").run(JSON.stringify({ ...row, seenAt: new Date(Date.now() - 31 * 86_400_000).toISOString() }), key);
    }
    const file = join(mkdtempSync(join(tmpdir(), "radar-prune-")), "data.db");
    await db(bb).backup(file);
    await harness.dispose();
    const second = await restartOn(file, {}, [ml, lane("other", "is:open other")]);
    await second.harness.runCli(["refresh"]);
    expect(Object.keys(await trackedKeys(second.bb))).toEqual(["github:o/r#6"]);
    await second.harness.dispose();
  });

  it("F3b an acknowledged mention that leaves the lane and comes back is not new again", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    const one = node("o/r", 1, { __typename: "Issue" });
    setState({ login: "steve", issueBody: "hey @steve please look", searches: [{ match: "mentions:@me", nodes: [one] }] });
    const { bb, harness } = await boot({}, [ml]);
    await harness.runCli(["refresh"]);
    await harness.callRpc("radar_acknowledge", { key: "github:o/r#1" });
    // #1 falls out of the lane's page for a refresh...
    setState({ login: "steve", issueBody: "hey @steve please look", searches: [{ match: "mentions:@me", nodes: [node("o/r", 2, { __typename: "Issue" })] }] });
    await harness.runCli(["refresh"]);
    // ...then returns after an unrelated update, with no new mention.
    setState({ login: "steve", issueBody: "hey @steve please look", searches: [{ match: "mentions:@me", nodes: [{ ...one, updatedAt: new Date().toISOString() }] }] });
    await harness.runCli(["refresh"]);
    const snap = (await harness.callRpc("radar_snapshot", null)) as { results: Record<string, { items: { number: number }[] }> };
    expect(snap.results.mentions!.items.map((i) => i.number)).toEqual([]);
    const entry = JSON.parse((db(bb).prepare("SELECT entry FROM mention_items WHERE key = ?").get("github:o/r#1") as { entry: string }).entry);
    expect(entry).toMatchObject({ generation: 1, acknowledged: 1 });
    await harness.dispose();
  });

  it("F3c a Mentions lane that fails to load keeps every tracked mention", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ login: "steve", issueBody: "hey @steve", searches: [{ match: "mentions:@me", nodes: [1, 2].map((n) => node("o/r", n, { __typename: "Issue" })) }] });
    const { bb, harness } = await boot({}, [ml]);
    await harness.runCli(["refresh"]);
    await harness.callRpc("radar_acknowledge", { key: "github:o/r#1" });
    // Restart with no results cache and GitHub search down: the lane loads nothing.
    db(bb).exec("DELETE FROM results_cache");
    const file = join(mkdtempSync(join(tmpdir(), "radar-fail-")), "data.db");
    await db(bb).backup(file);
    await harness.dispose();
    setState({ login: "steve", searchFail: true });
    const second = await restartOn(file, {}, [ml]);
    await second.harness.runCli(["refresh"]);
    expect(Object.keys(await trackedKeys(second.bb)).sort()).toEqual(["github:o/r#1", "github:o/r#2"]);
    const rows = db(second.bb).prepare("SELECT key, entry FROM mention_items").all() as { key: string; entry: string }[];
    expect(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.entry).acknowledged]))).toEqual({ "github:o/r#1": 1, "github:o/r#2": 0 });
    await second.harness.dispose();
  });

  it("F3d deleting the Mentions lane drops what was tracked", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ searches: [{ match: "mentions:@me", nodes: [node("o/r", 6)] }] });
    const { bb, harness } = await boot({}, [ml, lane("other", "is:open other")]);
    await harness.runCli(["refresh"]);
    expect(Object.keys(await trackedKeys(bb))).toEqual(["github:o/r#6"]);
    // Delete the Mentions lane: no mention calls at all, and nothing stays tracked.
    await harness.runCli(["remove", "mentions"]);
    clearCalls();
    await harness.runCli(["refresh"]);
    expect(calls().filter((c) => c.argv[1] === "--method")).toHaveLength(0);
    expect(Object.keys(await trackedKeys(bb))).toEqual([]);
    await harness.dispose();
  });

  it("F4 CLI list/status/scopes/hide-item agree with the panel: acknowledged mentions are gone", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ login: "steve", issueBody: "hey @steve please look", searches: [{ match: "mentions:@me", nodes: [node("o/r", 1, { __typename: "Issue" })] }] });
    const { harness } = await boot({}, [ml]);
    await harness.runCli(["refresh"]);
    await harness.callRpc("radar_acknowledge", { key: "github:o/r#1" });
    await harness.runCli(["refresh"]);
    const snap = (await harness.callRpc("radar_snapshot", null)) as { results: Record<string, { items: unknown[] }> };
    const cli = JSON.parse((await harness.runCli(["list", "--lane", "mentions", "--json"])).stdout);
    const status = (await harness.runCli(["status"])).stdout;
    expect(snap.results.mentions!.items).toHaveLength(0);
    expect(cli).toHaveLength(0);
    expect(status).toMatch(/\s0\s+mentions \[mentions\]/);
    const scopes = JSON.parse((await harness.runCli(["scopes", "--json"])).stdout) as { scopes: { key: string }[] };
    expect(scopes.scopes.map((entry) => entry.key)).not.toContain("o/r");
    expect((await harness.runCli(["hide-item", "github:o/r#1"])).exitCode).toBe(1);
    await harness.dispose();
  });

  it("F5 large mention state lives in SQLite, and a failing mention sync does not stop the board", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ login: "steve", comments: 950, searches: [{ match: "mentions:@me", nodes: [1, 2, 3].map((n) => node("o/r", n, { __typename: "Issue" })) }] });
    const { bb, harness } = await boot({}, [ml]);
    const r = await harness.runCli(["refresh"]);
    expect(r.exitCode).toBe(0);
    expect(await bb.storage.kv.get("mentions")).toBeUndefined();
    expect(await bb.storage.kv.get("mentionCandidates")).toBeUndefined();
    const rows = db(bb).prepare("SELECT COUNT(*) AS n FROM mention_items").get() as { n: number };
    expect(rows.n).toBe(3);
    expect(((await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string }).fetchedAt).not.toBe("");
    // Break mention storage: the sync fails, the refresh still lands and the CLI keeps working.
    db(bb).exec("DROP TABLE mention_candidates");
    setState({ login: "steve", searches: [{ match: "mentions:@me", nodes: [4].map((n) => node("o/r", n, { __typename: "Issue" })) }] });
    const before = ((await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string }).fetchedAt;
    await sleep(5);
    expect((await harness.runCli(["refresh"])).exitCode).toBe(0);
    const snap = (await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string; results: Record<string, { items: { number: number }[] }> };
    expect(snap.fetchedAt > before).toBe(true);
    expect(snap.results.mentions!.items.map((i) => i.number)).toEqual([4]);
    expect(harness.logEntries.some((e) => e.level === "warn" && /mention sync failed/.test(e.message))).toBe(true);
    expect((await harness.runCli(["status"])).exitCode).toBe(0);
    await harness.dispose();
  });

  it("F5c mention state and candidates in kv move to SQLite on load", async () => {
    const { createFakePluginHost } = await import("@get-bb/plugin-sdk/testing");
    const host = createFakePluginHost({ pluginId: "radar", settings: { ghPath: join(here, "gh"), dtPath: join(here, "dt") } as never });
    const entry = { generation: 2, acknowledged: 1, content: { body: { fingerprint: "f", mentioned: true } }, pending: null, readBarrier: false };
    await host.bb.storage.kv.set("mentions", { version: 1, accounts: { '["github.com","steve"]': { scope: "github.com", login: "steve", error: null, items: { "github:o/r#1": entry } } } });
    await host.bb.storage.kv.set("mentionCandidates", { "github:o/r#1": { key: "github:o/r#1", repo: "o/r", number: 1, kind: "issue" } });
    setState({ searches: [] });
    const { bb, harness } = await boot({}, [lane("a", "is:open alpha")], { host });
    expect(await bb.storage.kv.get("mentions")).toBeUndefined();
    expect(await bb.storage.kv.get("mentionCandidates")).toBeUndefined();
    const item = db(bb).prepare("SELECT entry FROM mention_items WHERE key = ?").get("github:o/r#1") as { entry: string };
    expect(JSON.parse(item.entry)).toEqual(entry);
    expect(await trackedKeys(bb)).toEqual({ "github:o/r#1": { key: "github:o/r#1", repo: "o/r", number: 1, kind: "issue", updatedAt: "", seenAt: "" } });
    await harness.dispose();
  });

  it("F6 a GraphQL partial error (e.g. a SAML-protected node) keeps the readable items with a non-fatal error", async () => {
    setState({ partialError: true, searches: [{ match: "alpha", nodes: [node("o/r", 1), node("o/r", 2)] }] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    await harness.runCli(["refresh"]);
    const status = (await harness.runCli(["status"])).stdout;
    expect(status).toMatch(/2\s+a \[a\]\s+ERROR: GitHub: 1 result\(s\) not accessible \(SAML\/permissions\)$/m);
    await harness.dispose();
  });

  it("F6b a failing tool's own \"dt:\" / \"gh:\" prefix is not repeated after the host name", async () => {
    setState({ deltaFail: true });
    const { harness } = await boot(DELTA, [{ ...lane("d", "is:open x"), sources: ["delta"] }]);
    await harness.runCli(["refresh"]);
    expect((await harness.runCli(["status"])).stdout).toMatch(/ERROR: Delta: 503 service unavailable$/m);
    await harness.dispose();
  });

  it("F7 editing a lane while refreshAll is queued does not leave it loading, nor fetch the old query", async () => {
    setState({ searches: [
      { match: "slow0", delayMs: 600, nodes: [node("o/r", 1)] },
      { match: "slow1", delayMs: 600, nodes: [node("o/r", 2)] },
      { match: "slow2", delayMs: 600, nodes: [node("o/r", 3)] },
      { match: "old-d", delayMs: 50, nodes: [node("o/r", 4)] },
      { match: "new-d", delayMs: 50, nodes: [node("o/r", 5)] },
    ] });
    const { harness } = await boot({}, [lane("a", "slow0"), lane("b", "slow1"), lane("c", "slow2"), lane("d", "old-d")]);
    const all = harness.runCli(["refresh"]);
    await sleep(100);
    await harness.runCli(["put", JSON.stringify(lane("d", "new-d"))]);
    await all;
    await sleep(200);
    const snap = (await harness.callRpc("radar_snapshot", null)) as { refreshing: boolean; results: Record<string, { loading: boolean; items: { number: number }[] }> };
    expect(snap.refreshing).toBe(false);
    expect(snap.results.d!.loading).toBe(false);
    expect(snap.results.d!.items.map((i) => i.number)).toEqual([5]);
    const queried = (match: string) => calls().filter((c) => c.argv[1] === "graphql" && c.argv.some((a) => a.startsWith("q=") && a.includes(match))).length;
    expect(queried("old-d")).toBe(0);
    await harness.dispose();
  });

  it("F7b concurrent refreshes of the same lane share one fetch", async () => {
    setState({ searches: [{ match: "once", delayMs: 300, nodes: [node("o/r", 1)] }] });
    const { harness } = await boot({}, [lane("a", "is:open once")]);
    clearCalls();
    await Promise.all([harness.callRpc("radar_refresh", { laneId: "a" }), harness.callRpc("radar_refresh", { laneId: "a" }), harness.runCli(["refresh"])]);
    expect(calls().filter((c) => c.argv[1] === "graphql")).toHaveLength(1);
    await harness.dispose();
  });

  it("F8 CLI rejects unknown lane ids and a missing --lane value", async () => {
    setState({ searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    await harness.runCli(["refresh"]);
    const seen = await harness.runCli(["seen", "typo"]);
    const list = await harness.runCli(["list", "--lane", "typo"]);
    const listMissing = await harness.runCli(["list", "--lane"]);
    expect([seen.exitCode, list.exitCode, listMissing.exitCode]).toEqual([1, 1, 1]);
    await harness.dispose();
  });

  it("radar_badge RPC matches GET /badge and tracks focus, hide-item, and mark-seen changes", async () => {
    setState({ searches: [{ match: "alpha", nodes: [node("o/a", 1)] }] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    const expectBadge = async (expectedNew: number) => {
      const rpcBadge = (await harness.callRpc("radar_badge", null)) as { new: number; fetchedAt: string };
      const httpBadge = (await (await harness.fetchHttp("GET", "/badge")).json()) as { new: number; fetchedAt: string };
      expect(rpcBadge).toEqual(httpBadge);
      expect(rpcBadge.new).toBe(expectedNew);
      expect(rpcBadge.fetchedAt).not.toBe("");
    };
    try {
      // First clean refresh seeds seen, so nothing is new yet.
      await harness.runCli(["refresh"]);
      await expectBadge(0);

      // Two new items arrive across two repos.
      setState({ searches: [{ match: "alpha", nodes: [node("o/a", 1), node("o/a", 2), node("o/b", 3)] }] });
      await harness.runCli(["refresh"]);
      await expectBadge(2);

      // Focus limits the badge to focused repos; turning Focus off restores the count.
      await harness.callRpc("radar_scope", { op: "focus", keys: ["o/a"] });
      await expectBadge(1);
      await harness.callRpc("radar_focus_set", { enabled: false });
      await expectBadge(2);

      // Hiding one item drops it from the badge; unhiding brings it back as new.
      await harness.callRpc("radar_hide_item", { key: "github:o/a#2" });
      await expectBadge(1);
      await harness.callRpc("radar_unhide_item", { key: "github:o/a#2" });
      await expectBadge(2);

      // Marking seen clears the badge.
      await harness.callRpc("radar_mark_seen", {});
      await expectBadge(0);
    } finally {
      await harness.dispose();
    }
  });
});

describe("audit: poll service", () => {
  it("F5b the poll service keeps running when mention sync fails", async () => {
    setState({ login: "steve", searches: [{ match: "mentions:@me", nodes: [1].map((n) => node("o/r", n, { __typename: "Issue" })) }] });
    const { bb, harness } = await boot({}, [{ id: "mentions", title: "m", sources: ["github"], query: "is:open mentions:@me", category: "all" }]);
    db(bb).exec("DROP TABLE mention_candidates");
    const run = harness.runService("poll");
    let outcome = "still running";
    run.done.then(() => { outcome = "resolved"; }, (e: unknown) => { outcome = `rejected: ${String(e).slice(0, 90)}`; });
    for (let i = 0; i < 100 && ((await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string }).fetchedAt === ""; i++) await sleep(50);
    await sleep(100);
    expect(((await harness.callRpc("radar_snapshot", null)) as { fetchedAt: string }).fetchedAt).not.toBe("");
    expect(outcome).toBe("still running");
    run.controller.abort();
    await harness.dispose();
  }, 15000);
});

describe("audit: CLI extras", () => {
  it("put without an id prints the id it created", async () => {
    setState({ searches: [] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    const put = await harness.runCli(["put", JSON.stringify({ title: "My New Lane", sources: ["github"], query: "is:open beta" })]);
    expect(put.exitCode).toBe(0);
    const lanes = JSON.parse((await harness.runCli(["lanes", "--json"])).stdout) as { id: string }[];
    const created = lanes.find((l) => l.id !== "a")!.id;
    expect(put.stdout).toBe(`Saved ${created}.`);
    await harness.dispose();
  });

  it("rebase --source with no value is a usage error", async () => {
    setState({ searches: [] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    for (const argv of [["rebase", "o/r#1", "--source"], ["rebase", "o/r#1", "--source", "--yes"]]) {
      const r = await harness.runCli(argv);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toMatch(/^Usage: bb radar rebase/);
    }
    await harness.dispose();
  });

  it("help and the radar skill list the flags the CLI accepts", async () => {
    const { readFileSync } = await import("node:fs");
    const skill = readFileSync(new URL("../../skills/radar/SKILL.md", import.meta.url), "utf8");
    setState({ searches: [] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    const help = (await harness.runCli(["help"])).stdout;
    for (const text of [help, skill]) {
      expect(text).toMatch(/radar add <description…> \[--dry-run\] \[--json\]/);
      expect(text).toMatch(/radar focus .*\[--json\]/);
      expect(text).toMatch(/radar hide-item <url\|key> \[--json\]/);
      expect(text).toMatch(/radar unhide-item <url\|key> \| --all \[--json\]/);
      expect(text).toMatch(/radar rebase .*\[--source github\|delta\]/);
    }
    await harness.dispose();
  });
});

describe("audit: restart and shutdown state", () => {
  const backup = async (bb: Bb) => {
    const file = join(mkdtempSync(join(tmpdir(), "radar-restart-")), "data.db");
    await db(bb).backup(file);
    return file;
  };
  type Snap = { results: Record<string, { items: { number: number; isNew: boolean; canAcknowledge?: boolean }[] }> };
  const badge = async (harness: Awaited<ReturnType<typeof boot>>["harness"]) => ((await harness.callRpc("radar_badge", null)) as { new: number }).new;

  it("G1 an acknowledged mention stays off the board and the badge after a restart, before any refresh", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    const nodes = [1, 2].map((n) => node("o/r", n, { __typename: "Issue" }));
    setState({ login: "steve", issueBody: "hey @steve please look", searches: [{ match: "mentions:@me", nodes }] });
    const { bb, harness } = await boot({}, [ml]);
    await harness.runCli(["refresh"]);
    // Something new arrives so both mentions count on the badge, then one is acknowledged.
    await bb.storage.kv.set("seen", { mentions: [] });
    await harness.callRpc("radar_acknowledge", { key: "github:o/r#1" });
    await sleep(300); // the acknowledgement's background sync
    const file = await backup(bb);
    await harness.dispose();
    const second = await restartOn(file, {}, [ml], { seen: { mentions: [] } });
    const snap = (await second.harness.callRpc("radar_snapshot", null)) as Snap;
    expect(snap.results.mentions!.items.map((i) => [i.number, i.canAcknowledge])).toEqual([[2, true]]);
    expect(await badge(second.harness)).toBe(1);
    await second.harness.dispose();
  });

  it("G2 items marked seen do not come back as new after a restart", async () => {
    const a = lane("a", "is:open alpha");
    setState({ searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({}, [a]);
    await harness.runCli(["refresh"]);
    setState({ searches: [{ match: "alpha", nodes: [node("o/r", 1), node("o/r", 2)] }] });
    await harness.runCli(["refresh"]);
    expect(await badge(harness)).toBe(1);
    await harness.callRpc("radar_mark_seen", {});
    // The cached rows follow the mark...
    const cached = JSON.parse((db(bb).prepare("SELECT result FROM results_cache WHERE lane_id = 'a'").get() as { result: string }).result) as { items: { isNew: boolean }[] };
    expect(cached.items.map((i) => i.isNew)).toEqual([false, false]);
    // ...and a cache written before the mark is corrected from the seen set on load.
    db(bb).prepare("UPDATE results_cache SET result = ? WHERE lane_id = 'a'").run(JSON.stringify({ ...cached, items: cached.items.map((i) => ({ ...i, isNew: true })) }));
    const file = await backup(bb);
    const seenValue = await bb.storage.kv.get("seen");
    await harness.dispose();
    const second = await restartOn(file, {}, [a], { seen: seenValue });
    const snap = (await second.harness.callRpc("radar_snapshot", null)) as Snap;
    expect(snap.results.a!.items.map((i) => i.isNew)).toEqual([false, false]);
    expect(await badge(second.harness)).toBe(0);
    await second.harness.dispose();
  });

  it("G3 a lane first read with a SAML warning still seeds its seen set, so later items are new", async () => {
    setState({ partialError: true, searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({}, [lane("a", "is:open alpha")]);
    await harness.runCli(["refresh"]);
    expect(await bb.storage.kv.get("seen")).toEqual({ a: ["github:o/r#1"] });
    setState({ partialError: true, searches: [{ match: "alpha", nodes: [node("o/r", 1), node("o/r", 2)] }] });
    await harness.runCli(["refresh"]);
    expect(await badge(harness)).toBe(1);
    await harness.dispose();
  });

  it("G3b a SAML warning on a Mentions lane does not block pruning of long-gone mentions", async () => {
    const ml = lane("mentions", "is:open mentions:@me");
    setState({ searches: [{ match: "mentions:@me", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({}, [ml]);
    await harness.runCli(["refresh"]);
    const row = (await trackedKeys(bb))["github:o/r#1"] as Record<string, unknown>;
    db(bb).prepare("UPDATE mention_candidates SET candidate = ? WHERE key = ?").run(JSON.stringify({ ...row, seenAt: new Date(Date.now() - 31 * 86_400_000).toISOString() }), "github:o/r#1");
    const file = await backup(bb);
    await harness.dispose();
    setState({ partialError: true, searches: [{ match: "mentions:@me", nodes: [node("o/r", 2)] }] });
    const second = await restartOn(file, {}, [ml]);
    await second.harness.runCli(["refresh"]);
    expect(Object.keys(await trackedKeys(second.bb))).toEqual(["github:o/r#2"]);
    await second.harness.dispose();
  });

  it("G4 a refresh cut off by shutdown writes no results cache", async () => {
    setState({ delayMs: 1500, searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({}, [lane("a", "is:open alpha")]);
    const handle = db(bb);
    const refresh = harness.runCli(["refresh"]);
    await sleep(200);
    await harness.dispose();
    await refresh.catch(() => undefined);
    if (handle.open) expect(handle.prepare("SELECT COUNT(*) AS n FROM results_meta").get()).toEqual({ n: 0 });
    expect(harness.logEntries.some((e) => /results cache write failed/.test(e.message))).toBe(false);
  });
});

describe("audit: services stop on their signal", () => {
  it("G5 poll returns at once when stopped during a slow refresh", async () => {
    setState({ delayMs: 4000, searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    const run = harness.runService("poll");
    await sleep(200);
    const started = Date.now();
    run.controller.abort();
    await run.done;
    expect(Date.now() - started).toBeLessThan(1000);
    await harness.dispose();
  }, 15000);

  it("G5b slack-context returns at once when stopped during its first wait", async () => {
    setState({ searches: [] });
    const { harness } = await boot({}, [lane("a", "is:open alpha")]);
    const run = harness.runService("slack-context");
    await sleep(50);
    const started = Date.now();
    run.controller.abort();
    await run.done;
    expect(Date.now() - started).toBeLessThan(1000);
    await harness.dispose();
  }, 15000);
});

describe("audit: slack CLI", () => {
  it("G6 `slack` on a cold start refreshes before it reads which items have threads", async () => {
    setState({ searches: [{ match: "alpha", nodes: [node("o/r", 1)] }] });
    const { bb, harness } = await boot({ slackMcpUrl: "https://gw.example.com/mcp", slackTokenCommand: "echo token" }, [lane("a", "is:open alpha")]);
    db(bb).prepare("INSERT INTO slack_threads (issue_key, channel_id, thread_ts, channel_name, permalink, latest_ts, synced_ts) VALUES (?, 'C1', '1700000000.000100', 'dev', 'https://slack.example.com/t', '1700000000.000100', '')").run("github:o/r#1");
    const out = await harness.runCli(["slack", "--json"]);
    expect(out.exitCode).toBe(0);
    expect((JSON.parse(out.stdout) as { items: { key: string }[] }).items.map((i) => i.key)).toEqual(["github:o/r#1"]);
    await harness.dispose();
  });
});
