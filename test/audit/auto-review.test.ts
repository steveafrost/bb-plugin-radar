// Auto Review against the fake host: what is spawned, how often, and what the row shows.
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { boot, deltaRow, node, setState } from "./harness";

const here = new URL("./", import.meta.url).pathname;
const lane = (id: string, query: string, extra: Record<string, unknown> = {}) => ({ id, title: id, sources: ["github"], query, category: "reviews", ...extra });
const REVIEWS = lane("rev", "is:open is:pr review-requested:@me");
const PROJECT = { id: "proj_or", kind: "standard", gitRemoteUrl: "https://github.com/o/r.git" };
const PERSONAL = { id: "proj_personal", kind: "personal", gitRemoteUrl: null };

type SpawnArgs = {
  projectId: string; environment: unknown; title: string; sectionId?: string; prompt?: string;
  input?: { type: string; text: string; mentions?: { resource: { name: string } }[] }[];
  pluginMetadata: Record<string, unknown>; providerId?: string; model?: string; reasoningLevel?: string; executionInputSources?: unknown;
};

async function start(settings: Record<string, unknown>, lanes: unknown[], options: { projects?: unknown[]; skills?: string[]; spawn?: (n: number) => unknown; archived?: Set<string> } = {}) {
  let spawned = 0;
  const projects = options.projects ?? [PROJECT, PERSONAL];
  const host = createFakePluginHost({
    pluginId: "radar",
    settings: { ghPath: join(here, "gh"), dtPath: join(here, "dt"), autoReview: true, ...settings } as never,
    sdk: {
      projects: { list: (args?: { includePersonal?: boolean }) => projects.filter((project) => args?.includePersonal === true || (project as { kind: string }).kind !== "personal") },
      threadSections: { list: () => [{ id: "sec_reviews", name: "Reviews" }] },
      skills: { list: () => ({ skills: (options.skills ?? []).map((name) => ({ name })) }) },
      threads: {
        // An archived thread reads back with archivedAt set, which is what makes Radar drop the row's link.
        get: ({ threadId }: { threadId: string }) => ({ id: threadId, archivedAt: options.archived?.has(threadId) === true ? 1 : null, deletedAt: null }),
        spawn: () => {
          spawned++;
          return options.spawn !== undefined ? options.spawn(spawned) : { id: `thr_${spawned}` };
        },
      },
    } as never,
  });
  const booted = await boot({}, lanes, { host });
  const spawns = () => booted.harness.sdk.callsTo("threads.spawn").map((args) => args[0] as SpawnArgs);
  const refresh = () => booted.harness.callRpc("radar_refresh", null) as Promise<{ reviews: Record<string, { threadId: string }>; autoReview: boolean; results: Record<string, { error: string; items: { key: string }[] }> }>;
  return { ...booted, spawns, refresh };
}
const search = (nodes: unknown[], match = "review-requested") => ({ searches: [{ match, nodes }] });

describe("audit: auto review", () => {
  it("never reviews the backlog, starts one thread for a PR that appears later, and links it to the row", async () => {
    setState(search([node("o/r", 1), node("o/r", 2)]));
    const { harness, spawns, refresh } = await start({}, [REVIEWS]);
    await refresh();
    await refresh();
    expect(spawns()).toHaveLength(0);

    setState(search([node("o/r", 3, { title: "Add widgets" }), node("o/r", 1), node("o/r", 2)]));
    const snap = await refresh();
    expect(spawns()).toHaveLength(1);
    const request = spawns()[0]!;
    expect(request.projectId).toBe("proj_personal");
    expect(request.environment).toEqual({ type: "host", workspace: { type: "personal" } });
    expect(request.title).toBe("Review o/r#3: Add widgets");
    expect(request.sectionId).toBe("sec_reviews");
    expect(request.pluginMetadata).toEqual({ itemKey: "github:o/r#3", url: "https://github.com/o/r/pull/3", action: "review", source: "github", auto: true });
    expect(request.prompt).toMatch(/^Review GitHub pull request o\/r#3\./);
    expect(request.prompt).toContain("Do not post comments, approve, or request changes until I say so.");
    expect(request.providerId).toBeUndefined();
    expect(request.executionInputSources).toBeUndefined();
    // The row reads `reviews`, as for a manual review; the snapshot says Auto Review is on.
    expect(snap.reviews["github:o/r#3"]).toEqual(expect.objectContaining({ threadId: "thr_1" }));
    expect(snap.autoReview).toBe(true);

    await refresh();
    await refresh();
    expect(spawns()).toHaveLength(1);
    expect((await harness.runCli(["status"])).stdout).toContain("auto review: ON for rev");
    await harness.dispose();
  });

  it("does not start a second thread after a plugin reload, nor review what was listed before it", async () => {
    setState(search([node("o/r", 1)]));
    const first = await start({}, [REVIEWS]);
    await first.refresh();
    setState(search([node("o/r", 2), node("o/r", 1)]));
    await first.refresh();
    expect(first.spawns()).toHaveLength(1);
    // Even with the row's thread link gone (the thread was archived), the key stays handled.
    await first.bb.storage.kv.delete("reviews");
    const { default: plugin } = await import("../../server");
    const next = await first.harness.reload(plugin);
    await next.harness.callRpc("radar_refresh", null);
    await next.harness.callRpc("radar_refresh", null);
    // The reloaded host records its own calls: none, where a second thread would be one.
    expect(next.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
    // The stored state survives: a PR that appears after the reload is reviewed without a new baseline.
    setState(search([node("o/r", 3), node("o/r", 2), node("o/r", 1)]));
    await next.harness.callRpc("radar_refresh", null);
    expect(next.harness.sdk.callsTo("threads.spawn").map((args) => (args[0] as SpawnArgs).pluginMetadata.itemKey)).toEqual(["github:o/r#3"]);
    await next.harness.dispose();
  });

  it("starts one thread when two lanes hold the same PR and both refresh at once", async () => {
    const lanes = [REVIEWS, lane("team", "is:open is:pr team-review-requested:acme/pay")];
    setState({ searches: [] });
    const { harness, spawns, refresh } = await start({}, lanes);
    await refresh();
    setState({ searches: [{ match: "team-review-requested", nodes: [node("o/r", 7)] }, { match: "review-requested:@me", nodes: [node("o/r", 7)] }] });
    await Promise.all([
      harness.callRpc("radar_refresh", { laneId: "rev" }),
      harness.callRpc("radar_refresh", { laneId: "team" }),
      harness.callRpc("radar_refresh", null),
    ]);
    await refresh();
    expect(spawns().map((request) => request.pluginMetadata.itemKey)).toEqual(["github:o/r#7"]);
    await harness.dispose();
  });

  it("starts at most 3 per refresh; the rest start on the next one", async () => {
    setState(search([]));
    const { harness, spawns, refresh } = await start({}, [REVIEWS]);
    await refresh();
    setState(search([1, 2, 3, 4, 5].map((n) => node("o/r", n))));
    await refresh();
    expect(spawns()).toHaveLength(3);
    await refresh();
    expect(spawns()).toHaveLength(5);
    await refresh();
    expect(spawns()).toHaveLength(5);
    expect(new Set(spawns().map((request) => request.pluginMetadata.itemKey)).size).toBe(5);
    await harness.dispose();
  });

  it("skips reviewed-by lanes, drafts (until ready), issues and hidden items", async () => {
    const lanes = [REVIEWS, lane("done", "is:open is:pr reviewed-by:@me")];
    setState({ searches: [] });
    const { harness, spawns, refresh } = await start({}, lanes);
    await refresh();
    setState({ searches: [
      { match: "reviewed-by", nodes: [node("o/r", 20)] },
      { match: "review-requested", nodes: [node("o/r", 21, { isDraft: true }), node("o/r", 22, { __typename: "Issue" }), node("o/r", 23)] },
    ] });
    await harness.callRpc("radar_refresh", { laneId: "done" });
    await harness.callRpc("radar_hide_item", { key: "github:o/r#20" }).catch(() => undefined);
    // Hide #23 before Auto Review sees it: the lane is refreshed without a cycle by pausing the setting.
    await harness.setSettings({ autoReview: false });
    await refresh();
    await harness.callRpc("radar_hide_item", { key: "github:o/r#23" });
    await harness.setSettings({ autoReview: true });
    await refresh(); // re-baseline: everything listed is recorded
    expect(spawns()).toHaveLength(0);
    setState({ searches: [{ match: "review-requested", nodes: [node("o/r", 24, { isDraft: true }), node("o/r", 25)] }] });
    await refresh();
    expect(spawns().map((request) => request.pluginMetadata.itemKey)).toEqual(["github:o/r#25"]);
    // The draft becomes ready: now it is reviewed.
    setState({ searches: [{ match: "review-requested", nodes: [node("o/r", 24), node("o/r", 25)] }] });
    await refresh();
    expect(spawns().map((request) => request.pluginMetadata.itemKey)).toEqual(["github:o/r#25", "github:o/r#24"]);
    await harness.dispose();
  });

  it("does not review a hidden PR, also after it is unhidden", async () => {
    setState(search([node("o/r", 1)]));
    const { harness, spawns, refresh } = await start({}, [REVIEWS]);
    await refresh();
    await harness.callRpc("radar_hide_item", { key: "github:o/r#1" });
    // The hidden PR was on the baseline; it stays handled after it is unhidden.
    setState(search([node("o/r", 1), node("o/r", 2)]));
    await refresh();
    expect(spawns().map((request) => request.pluginMetadata.itemKey)).toEqual(["github:o/r#2"]);
    await harness.callRpc("radar_unhide_item", { key: "github:o/r#1" });
    await refresh();
    expect(spawns()).toHaveLength(1);
    await harness.dispose();
  });

  it("turning it off stops spawns at once; turning it on records the board again", async () => {
    setState(search([node("o/r", 1)]));
    const { harness, spawns, refresh } = await start({}, [REVIEWS]);
    await refresh();
    await harness.setSettings({ autoReview: false });
    setState(search([node("o/r", 2), node("o/r", 1)]));
    const off = await refresh();
    expect(off.autoReview).toBe(false);
    expect(spawns()).toHaveLength(0);
    // #2 arrived while it was off: it is backlog now.
    await harness.setSettings({ autoReview: true });
    await refresh();
    await refresh();
    expect(spawns()).toHaveLength(0);
    setState(search([node("o/r", 3), node("o/r", 2), node("o/r", 1)]));
    await refresh();
    expect(spawns().map((request) => request.pluginMetadata.itemKey)).toEqual(["github:o/r#3"]);
    await harness.dispose();
  });

  it("stops a running cycle before its next spawn when turned off", async () => {
    setState(search([]));
    let harnessRef: { setSettings(values: Record<string, unknown>): Promise<void> } | undefined;
    const { harness, spawns, refresh } = await start({}, [REVIEWS], {
      spawn: async (n) => {
        await harnessRef!.setSettings({ autoReview: false });
        return { id: `thr_${n}` };
      },
    });
    harnessRef = harness as never;
    await refresh();
    setState(search([node("o/r", 1), node("o/r", 2), node("o/r", 3)]));
    await refresh();
    expect(spawns()).toHaveLength(1);
    await harness.dispose();
  });

  it("a failed spawn does not fail the refresh, is retried once on the BB default model, then dropped", async () => {
    setState(search([]));
    const { harness, spawns, refresh } = await start({ autoReviewModel: "pi/anthropic/claude-fable-5-2 medium" }, [REVIEWS], {
      spawn: () => {
        throw new Error("provider unavailable");
      },
    });
    await refresh();
    setState(search([node("o/r", 1)]));
    const snap = await refresh();
    expect(snap.results.rev!.error).toBe("");
    expect(snap.results.rev!.items.map((item) => item.key)).toEqual(["github:o/r#1"]);
    expect(snap.reviews["github:o/r#1"]).toBeUndefined();
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]).toEqual(expect.objectContaining({
      providerId: "pi", model: "anthropic/claude-fable-5-2", reasoningLevel: "medium",
      executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit" },
    }));
    await refresh();
    expect(spawns()).toHaveLength(2);
    expect(spawns()[1]!.providerId).toBeUndefined();
    expect(spawns()[1]!.executionInputSources).toBeUndefined();
    await refresh();
    await refresh();
    expect(spawns()).toHaveLength(2);
    await harness.dispose();
  });

  it("a malformed model falls back to the BB default and the review still starts", async () => {
    setState(search([]));
    const { harness, spawns, refresh } = await start({ autoReviewModel: "just-a-model" }, [REVIEWS]);
    await refresh();
    setState(search([node("o/r", 1)]));
    await refresh();
    expect(spawns()).toHaveLength(1);
    expect(spawns()[0]!.providerId).toBeUndefined();
    expect(spawns()[0]!.model).toBeUndefined();
    await harness.dispose();
  });

  it("sends the first installed skill as the mention and names the others in the prompt", async () => {
    setState(search([]));
    const { harness, spawns, refresh } = await start(
      { autoReviewSkills: "not-installed, code-review, /security-review", reviewSkill: "ignored-when-list-set" },
      [REVIEWS],
      { skills: ["code-review", "security-review", "ignored-when-list-set"] },
    );
    await refresh();
    setState(search([node("o/r", 1)]));
    await refresh();
    const request = spawns()[0]!;
    expect(request.prompt).toBeUndefined();
    expect(request.input).toHaveLength(1);
    const text = request.input![0]!.text;
    expect(text).toMatch(/^\/code-review Before you start, also load and follow this installed skill: `security-review`\.\n\nReview GitHub pull request o\/r#1\./);
    expect(request.input![0]!.mentions!.map((mention) => mention.resource.name)).toEqual(["code-review"]);
    await harness.dispose();
  });

  it("uses the reviewSkill setting when no auto review skills are set", async () => {
    setState(search([]));
    const { harness, spawns, refresh } = await start({ reviewSkill: "code-review" }, [REVIEWS], { skills: ["code-review"] });
    await refresh();
    setState(search([node("o/r", 1)]));
    await refresh();
    expect(spawns()[0]!.input![0]!.text).toMatch(/^\/code-review Review GitHub pull request o\/r#1\./);
    await harness.dispose();
  });

  it("never uses the project matched or remembered for the repo: always the personal project and workspace", async () => {
    setState(search([node("o/r", 1)]));
    const { bb, harness, spawns, refresh } = await start({ reviewSkill: "code-review" }, [REVIEWS], { skills: ["code-review"] });
    await refresh();
    // A manual review remembers proj_or for o/r, on top of the git remote match.
    await harness.callRpc("radar_review_start", {
      key: "github:o/r#1",
      request: { projectId: "proj_or", environment: { type: "project-default" }, input: [{ type: "text", text: "Review it", mentions: [] }] },
    });
    expect(await bb.storage.kv.get("reviewProjects")).toEqual({ "o/r": "proj_or" });
    setState(search([node("o/r", 2), node("o/r", 1)]));
    await refresh();
    const auto = spawns().filter((request) => (request.pluginMetadata as { auto?: boolean }).auto === true);
    expect(auto).toHaveLength(1);
    expect(auto[0]!.projectId).toBe("proj_personal");
    expect(auto[0]!.projectId).not.toBe("proj_or");
    expect(auto[0]!.environment).toEqual({ type: "host", workspace: { type: "personal" } });
    expect(JSON.stringify(auto[0])).not.toContain("project-default");
    // The skill check reads the personal project, not the matched one.
    const skillReads = harness.sdk.callsTo("skills.list").map((args) => (args[0] as { projectId: string }).projectId);
    expect(skillReads[skillReads.length - 1]).toBe("proj_personal");
    expect(auto[0]!.input![0]!.text).toMatch(/^\/code-review Review GitHub pull request o\/r#2\./);
    // An unattended choice does not change the project remembered for the repo.
    expect(await bb.storage.kv.get("reviewProjects")).toEqual({ "o/r": "proj_or" });
    await harness.dispose();
  });

  it("without a personal project it skips and does not retry", async () => {

    setState(search([]));
    const none = await start({}, [REVIEWS], { projects: [] });
    await none.refresh();
    setState(search([node("x/y", 1)]));
    const snap = await none.refresh();
    expect(snap.results.rev!.error).toBe("");
    await none.refresh();
    expect(none.spawns()).toHaveLength(0);
    const projectReads = none.harness.sdk.callsTo("projects.list").length;
    await none.refresh();
    expect(none.harness.sdk.callsTo("projects.list")).toHaveLength(projectReads);
    await none.harness.dispose();
  });

  it("reviews Delta PRs, and baselines a lane only from a full read of its hosts", async () => {
    const DELTA = { deltaHost: "delta.example.com", deltaRepo: "acme/mono" };
    const both = lane("rev", "is:open is:pr review-requested:@me", { sources: ["delta", "github"] });
    // Delta is down on the first read: its backlog must not look new when it recovers.
    setState({ ...search([node("o/r", 1)]), deltaFail: true, deltaItems: [deltaRow(5)] });
    const { harness, spawns, refresh } = await start(DELTA, [both], { projects: [{ id: "proj_mono", kind: "standard", gitRemoteUrl: "https://delta.example.com/acme/mono" }, PERSONAL] });
    await refresh();
    setState({ ...search([node("o/r", 1)]), deltaItems: [deltaRow(5)] });
    await refresh();
    expect(spawns()).toHaveLength(0);
    setState({ ...search([node("o/r", 1)]), deltaItems: [deltaRow(6), deltaRow(5)] });
    await refresh();
    expect(spawns()).toHaveLength(1);
    // The Delta repo matches proj_mono, and the auto review still does not run there.
    expect(spawns()[0]!.projectId).toBe("proj_personal");
    expect(spawns()[0]!.environment).toEqual({ type: "host", workspace: { type: "personal" } });
    expect(spawns()[0]!.pluginMetadata).toEqual(expect.objectContaining({ itemKey: "delta:acme/mono#6", source: "delta", auto: true }));
    expect(spawns()[0]!.prompt).toContain("dt --host delta.example.com -R acme/mono pr view 6");
    await harness.dispose();
  });

  it("is off by default: nothing is spawned and the manual review still works", async () => {
    setState(search([node("o/r", 1)]));
    const { bb, harness, spawns, refresh } = await start({ autoReview: false }, [REVIEWS]);
    await refresh();
    setState(search([node("o/r", 2), node("o/r", 1)]));
    const snap = await refresh();
    expect(snap.autoReview).toBe(false);
    expect(spawns()).toHaveLength(0);
    const started = (await harness.callRpc("radar_review_start", {
      key: "github:o/r#2",
      request: { projectId: "proj_or", environment: { type: "project-default" }, input: [{ type: "text", text: "Review it", mentions: [] }] },
    })) as { threadId: string };
    expect(started.threadId).toBe("thr_1");
    expect(spawns()[0]!.pluginMetadata).toEqual({ itemKey: "github:o/r#2", url: "https://github.com/o/r/pull/2", action: "review", source: "github" });
    expect(await bb.storage.kv.get("reviewProjects")).toEqual({ "o/r": "proj_or" });
    await harness.dispose();
  });

  describe("Review listed PRs", () => {
    type Snap = { reviews: Record<string, { threadId: string; auto?: boolean }>; autoQueue: Record<string, string[]> };
    const five = () => [1, 2, 3, 4, 5].map((n) => node("o/r", n));
    const queue = (harness: { callRpc(name: string, input: unknown): Promise<unknown> }, laneId = "rev", keys?: string[]) =>
      harness.callRpc("radar_auto_review_queue", { laneId, ...(keys === undefined ? {} : { keys }) }) as Promise<Snap>;
    const keysOf = (requests: SpawnArgs[]) => requests.map((request) => request.pluginMetadata.itemKey);

    it("starts nothing on enable; the action starts 3 at once and drains the rest over refreshes", async () => {
      setState(search(five()));
      const { harness, spawns, refresh } = await start({ autoReview: false }, [REVIEWS]);
      await refresh();
      await harness.setSettings({ autoReview: true });
      const idle = (await refresh()) as unknown as Snap;
      await refresh();
      expect(spawns()).toHaveLength(0);
      expect(idle.autoQueue).toEqual({});

      const first = await queue(harness);
      expect(spawns()).toHaveLength(3);
      expect(first.autoQueue).toEqual({ rev: ["github:o/r#4", "github:o/r#5"] });
      expect((await harness.runCli(["status"])).stdout).toContain("auto review: ON for rev · 2 queued");
      // The same spawn path as an auto review, and the link says it was automatic.
      const request = spawns()[0]!;
      expect(request.projectId).toBe("proj_personal");
      expect(request.environment).toEqual({ type: "host", workspace: { type: "personal" } });
      expect(request.sectionId).toBe("sec_reviews");
      expect(request.pluginMetadata).toEqual(expect.objectContaining({ itemKey: "github:o/r#1", action: "review", auto: true }));
      expect(first.reviews["github:o/r#1"]).toEqual(expect.objectContaining({ threadId: "thr_1", auto: true }));

      const second = (await refresh()) as unknown as Snap;
      expect(spawns()).toHaveLength(5);
      expect(second.autoQueue).toEqual({});
      expect((await harness.runCli(["status"])).stdout).not.toContain("queued");
      // Nothing is queued twice: the action has nothing left, and more refreshes start nothing.
      await queue(harness);
      await refresh();
      expect(spawns()).toHaveLength(5);
      expect(new Set(keysOf(spawns())).size).toBe(5);
      await harness.dispose();
    });

    it("queues only eligible PRs: no drafts, issues, hidden items, or PRs that already have a thread", async () => {
      setState(search([node("o/r", 1), node("o/r", 2, { isDraft: true }), node("o/r", 3, { __typename: "Issue" }), node("o/r", 4), node("o/r", 5), node("o/r", 6)]));
      const { harness, spawns, refresh } = await start({}, [REVIEWS, lane("done", "is:open is:pr reviewed-by:@me")]);
      await refresh();
      await harness.callRpc("radar_hide_item", { key: "github:o/r#4" });
      await harness.callRpc("radar_review_start", {
        key: "github:o/r#5",
        request: { projectId: "proj_or", environment: { type: "project-default" }, input: [{ type: "text", text: "Review it", mentions: [] }] },
      });
      // Only the keys the panel confirmed are queued, and only those still eligible.
      const snap = await queue(harness, "rev", ["github:o/r#1", "github:o/r#2", "github:o/r#4", "github:o/r#5", "github:x/y#9"]);
      expect(keysOf(spawns().filter((request) => request.pluginMetadata.auto === true))).toEqual(["github:o/r#1"]);
      expect(snap.autoQueue).toEqual({});
      // The manual review's link is not marked automatic.
      expect(snap.reviews["github:o/r#5"]!.auto).toBeUndefined();
      await queue(harness);
      expect(keysOf(spawns().filter((request) => request.pluginMetadata.auto === true))).toEqual(["github:o/r#1", "github:o/r#6"]);
      // Not for a lane Auto Review does not cover, an unknown lane, or with the setting off.
      await expect(queue(harness, "done")).rejects.toThrow(/does not cover/);
      await expect(queue(harness, "nope")).rejects.toThrow(/No lane/);
      await harness.setSettings({ autoReview: false });
      await expect(queue(harness)).rejects.toThrow(/Auto Review is off/);
      await harness.dispose();
    });

    it("drops a queued PR that leaves the lane, is hidden, or gets a manual review before its turn", async () => {
      setState(search([1, 2, 3, 4, 5, 6, 7].map((n) => node("o/r", n))));
      const { harness, spawns, refresh } = await start({}, [REVIEWS]);
      await refresh();
      const first = await queue(harness);
      expect(first.autoQueue).toEqual({ rev: ["github:o/r#4", "github:o/r#5", "github:o/r#6", "github:o/r#7"] });
      // #4 leaves the lane, #5 is hidden, #6 gets a manual review; only #7 is left to start.
      await harness.callRpc("radar_hide_item", { key: "github:o/r#5" });
      await harness.callRpc("radar_review_start", {
        key: "github:o/r#6",
        request: { projectId: "proj_or", environment: { type: "project-default" }, input: [{ type: "text", text: "Review it", mentions: [] }] },
      });
      setState(search([1, 2, 3, 5, 6, 7].map((n) => node("o/r", n))));
      const next = (await refresh()) as unknown as Snap;
      expect(next.autoQueue).toEqual({});
      expect(keysOf(spawns().filter((request) => request.pluginMetadata.auto === true))).toEqual(["github:o/r#1", "github:o/r#2", "github:o/r#3", "github:o/r#7"]);
      // #4 comes back: it was dropped, and it is backlog, so nothing starts.
      setState(search([1, 2, 3, 4, 5, 6, 7].map((n) => node("o/r", n))));
      await refresh();
      expect(spawns()).toHaveLength(5);
      await harness.dispose();
    });

    it("keeps the queue over a plugin reload and starts no second thread", async () => {
      setState(search(five()));
      const first = await start({}, [REVIEWS]);
      await first.refresh();
      await queue(first.harness);
      expect(first.spawns()).toHaveLength(3);
      expect(await first.bb.storage.kv.get("autoReviewQueue")).toEqual({ rev: ["github:o/r#4", "github:o/r#5"] });
      const { default: plugin } = await import("../../server");
      const next = await first.harness.reload(plugin);
      const loaded = (await next.harness.callRpc("radar_snapshot", null)) as Snap;
      expect(loaded.autoQueue).toEqual({ rev: ["github:o/r#4", "github:o/r#5"] });
      await next.harness.callRpc("radar_refresh", null);
      await next.harness.callRpc("radar_refresh", null);
      expect(next.harness.sdk.callsTo("threads.spawn").map((args) => (args[0] as SpawnArgs).pluginMetadata.itemKey)).toEqual(["github:o/r#4", "github:o/r#5"]);
      expect(await next.bb.storage.kv.get("autoReviewQueue")).toEqual({});
      await next.harness.dispose();
    });

    it("shares the cap with new arrivals, and turning Auto Review off empties the queue", async () => {
      setState(search(five()));
      const { bb, harness, spawns, refresh } = await start({}, [REVIEWS]);
      await refresh();
      await queue(harness);
      // Two new PRs arrive: they go first, and one queued PR fills the cap of 3.
      setState(search([node("o/r", 8), node("o/r", 9), ...five()]));
      const snap = (await refresh()) as unknown as Snap;
      expect(keysOf(spawns()).slice(3)).toEqual(["github:o/r#8", "github:o/r#9", "github:o/r#4"]);
      expect(snap.autoQueue).toEqual({ rev: ["github:o/r#5"] });
      await harness.setSettings({ autoReview: false });
      await harness.setSettings({ autoReview: true });
      await refresh();
      await refresh();
      expect(spawns()).toHaveLength(6);
      expect(await bb.storage.kv.get("autoReviewQueue")).toEqual({});
      await harness.dispose();
    });

    it("a failed queued spawn follows the retry rule: once more on the next refresh, then dropped", async () => {
      setState(search([node("o/r", 1)]));
      const { harness, spawns, refresh } = await start({}, [REVIEWS], {
        spawn: () => {
          throw new Error("provider unavailable");
        },
      });
      await refresh();
      const snap = await queue(harness);
      expect(spawns()).toHaveLength(1);
      expect(snap.autoQueue).toEqual({});
      await refresh();
      expect(spawns()).toHaveLength(2);
      await refresh();
      await refresh();
      expect(spawns()).toHaveLength(2);
      await harness.dispose();
    });

    it("bb radar auto-review needs --yes, names what it queues, and reports the queue", async () => {
      setState(search(five()));
      const { harness, spawns, refresh } = await start({}, [REVIEWS]);
      await refresh();
      const dry = await harness.runCli(["auto-review", "--lane", "rev"]);
      expect(dry.exitCode).toBe(1);
      expect(dry.stderr).toContain("review threads for 5 listed PRs");
      expect(dry.stderr).toContain("github:o/r#5");
      expect(spawns()).toHaveLength(0);
      const run = await harness.runCli(["auto-review", "--lane", "rev", "--yes", "--json"]);
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout!)).toEqual(expect.objectContaining({ laneId: "rev", queued: 5, waiting: 2 }));
      expect(spawns()).toHaveLength(3);
      await refresh();
      const again = await harness.runCli(["auto-review", "--lane", "rev", "--yes"]);
      expect(again.stdout).toContain("No listed PR");
      expect((await harness.runCli(["auto-review"])).exitCode).toBe(1);
      expect((await harness.runCli(["auto-review", "--lane", "nope", "--yes"])).stderr).toContain("No lane");
      await harness.dispose();
    });

    describe("after the auto review thread is archived", () => {
      type Listed = Snap & { autoListable: Record<string, string[]> };
      const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      /**
       * What an archive does: the poll service refreshes, reads each linked thread, and drops the
       * links of archived ones. Returns the snapshot once those links are gone.
       */
      async function archive(harness: Awaited<ReturnType<typeof start>>["harness"], archived: Set<string>, threadIds: string[]): Promise<Listed> {
        for (const id of threadIds) archived.add(id);
        const service = harness.runService("poll");
        let snap = (await harness.callRpc("radar_snapshot", null)) as Listed;
        for (let i = 0; i < 100 && Object.values(snap.reviews).some((review) => archived.has(review.threadId)); i++) {
          await tick(20);
          snap = (await harness.callRpc("radar_snapshot", null)) as Listed;
        }
        service.controller.abort();
        await service.done;
        expect(Object.values(snap.reviews).filter((review) => archived.has(review.threadId))).toEqual([]);
        return snap;
      }
      const all = five().map((entry) => `github:o/r#${(entry as { number: number }).number}`);
      /** Five listed PRs, all auto-reviewed through the action, then all five threads archived. */
      async function reviewedAndArchived() {
        setState(search(five()));
        const archived = new Set<string>();
        const booted = await start({}, [REVIEWS], { archived });
        const before = (await booted.refresh()) as unknown as Listed;
        // The panel's confirm count reads this set.
        expect(before.autoListable).toEqual({ rev: all });
        await queue(booted.harness);
        await booted.refresh();
        expect(booted.spawns()).toHaveLength(5);
        const gone = await archive(booted.harness, archived, ["thr_1", "thr_2", "thr_3", "thr_4", "thr_5"]);
        expect(gone.reviews).toEqual({});
        return { ...booted, archived, gone };
      }

      it("the action offers and queues nothing, and no second thread starts", async () => {
        const { harness, spawns, refresh, gone } = await reviewedAndArchived();
        // "Start reviews for N listed PRs?": N is 0, so the button is not offered.
        expect(gone.autoListable).toEqual({});
        expect(((await refresh()) as unknown as Listed).autoListable).toEqual({});
        const snap = await queue(harness);
        expect(snap.autoQueue).toEqual({});
        // Keys the panel confirmed before the archive are refused too.
        expect((await queue(harness, "rev", all)).autoQueue).toEqual({});
        await refresh();
        await refresh();
        expect(spawns()).toHaveLength(5);
        expect((await harness.runCli(["status"])).stdout).not.toContain("queued");
        await harness.dispose();
      });

      it("bb radar auto-review previews none, queues none with --yes, and reports 0 as JSON", async () => {
        const { harness, spawns, refresh } = await reviewedAndArchived();
        const dry = await harness.runCli(["auto-review", "--lane", "rev"]);
        expect(dry.exitCode).toBe(0);
        expect(dry.stdout).toContain("No listed PR in rev needs a review; nothing queued");
        const run = await harness.runCli(["auto-review", "--lane", "rev", "--yes"]);
        expect(run.exitCode).toBe(0);
        expect(run.stdout).toContain("nothing queued");
        const json = await harness.runCli(["auto-review", "--lane", "rev", "--yes", "--json"]);
        expect(JSON.parse(json.stdout!)).toEqual({ laneId: "rev", queued: 0, keys: [], waiting: 0 });
        await refresh();
        expect(spawns()).toHaveLength(5);
        await harness.dispose();
      });

      it("stays so after a plugin reload, for the action and the CLI", async () => {
        const first = await reviewedAndArchived();
        expect(await first.bb.storage.kv.get("reviews")).toEqual({});
        const { default: plugin } = await import("../../server");
        const next = await first.harness.reload(plugin);
        const loaded = (await next.harness.callRpc("radar_refresh", null)) as Listed;
        expect(loaded.reviews).toEqual({});
        expect(loaded.autoListable).toEqual({});
        expect(((await next.harness.callRpc("radar_auto_review_queue", { laneId: "rev" })) as Listed).autoQueue).toEqual({});
        const json = await next.harness.runCli(["auto-review", "--lane", "rev", "--yes", "--json"]);
        expect(JSON.parse(json.stdout!)).toEqual({ laneId: "rev", queued: 0, keys: [], waiting: 0 });
        await next.harness.callRpc("radar_refresh", null);
        await next.harness.callRpc("radar_refresh", null);
        expect(next.harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
        await next.harness.dispose();
      });

      it("a manual review of such a PR still starts, and a PR that was only listed is still offered", async () => {
        setState(search(five()));
        const archived = new Set<string>();
        const { harness, spawns, refresh } = await start({}, [REVIEWS], { archived });
        await refresh();
        await queue(harness, "rev", ["github:o/r#1"]);
        expect(spawns()).toHaveLength(1);
        const gone = await archive(harness, archived, ["thr_1"]);
        // #1 had its auto review; #2 to #5 were only recorded at the baseline.
        expect(gone.autoListable).toEqual({ rev: all.slice(1) });
        const manual = (await harness.callRpc("radar_review_start", {
          key: "github:o/r#1",
          request: { projectId: "proj_or", environment: { type: "project-default" }, input: [{ type: "text", text: "Review it", mentions: [] }] },
        })) as { threadId: string };
        expect(manual.threadId).toBe("thr_2");
        expect(spawns()[1]!.pluginMetadata).toEqual({ itemKey: "github:o/r#1", url: "https://github.com/o/r/pull/1", action: "review", source: "github" });
        await harness.dispose();
      });
    });

    it("a PR whose spawn failed twice is offered again, and reviewed once the spawn works", async () => {
      setState(search([node("o/r", 1)]));
      const { harness, spawns, refresh } = await start({}, [REVIEWS], {
        spawn: (n) => {
          if (n <= 2) throw new Error("provider unavailable");
          return { id: `thr_${n}` };
        },
      });
      await refresh();
      await queue(harness);
      // After the first failure it is waiting for its automatic retry, and still listed.
      const retrying = (await harness.callRpc("radar_snapshot", null)) as { autoListable: Record<string, string[]> };
      expect(retrying.autoListable).toEqual({ rev: ["github:o/r#1"] });
      const givenUp = (await refresh()) as unknown as { autoListable: Record<string, string[]> };
      expect(spawns()).toHaveLength(2);
      expect(givenUp.autoListable).toEqual({ rev: ["github:o/r#1"] });
      const dry = await harness.runCli(["auto-review", "--lane", "rev"]);
      expect(dry.stderr).toContain("review threads for 1 listed PR ");
      const done = (await queue(harness)) as Snap & { autoListable: Record<string, string[]> };
      expect(spawns()).toHaveLength(3);
      expect(done.reviews["github:o/r#1"]).toEqual(expect.objectContaining({ threadId: "thr_3", auto: true }));
      expect(done.autoListable).toEqual({});
      await harness.dispose();
    });

    it("a second click while the first batch still starts queues nothing twice", async () => {
      setState(search([1, 2, 3].map((n) => node("o/r", n))));
      const { harness, spawns, refresh } = await start({}, [REVIEWS], {
        spawn: (n) => new Promise((resolve) => setTimeout(() => resolve({ id: `thr_${n}` }), 60)),
      });
      await refresh();
      const first = queue(harness);
      // The first thread is being created: #2 and #3 have left the queue and have no link yet.
      for (let i = 0; i < 100 && spawns().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(spawns()).toHaveLength(1);
      const during = (await harness.callRpc("radar_snapshot", null)) as { autoListable: Record<string, string[]> };
      expect(during.autoListable).toEqual({});
      const second = await harness.runCli(["auto-review", "--lane", "rev", "--yes", "--json"]);
      expect(JSON.parse(second.stdout!)).toEqual({ laneId: "rev", queued: 0, keys: [], waiting: 0 });
      await first;
      await refresh();
      expect(keysOf(spawns())).toEqual(["github:o/r#1", "github:o/r#2", "github:o/r#3"]);
      await harness.dispose();
    });
  });
});
