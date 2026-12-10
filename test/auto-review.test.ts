import { describe, expect, it } from "vitest";
import {
  AUTO_REVIEW_CAP,
  autoReviewStarted,
  autoReviewable,
  listedReviewable,
  modelSpawnFields,
  parseAutoReviewModel,
  parseAutoReviewSkills,
  planAutoQueue,
  pruneAutoSeen,
  selectAutoReviews,
  withExtraSkills,
  type AutoCandidate,
  type AutoSeenStatus,
} from "../auto-review";
import { DEFAULT_LANES, inferCategory, isReviewRequestLane } from "../lanes";

const gh = (query: string, sources: string[] = ["github"]) => ({ sources, query });

describe("isReviewRequestLane", () => {
  it("is true for a positive review-requested qualifier on a live source", () => {
    expect(isReviewRequestLane(gh("is:open is:pr review-requested:@me"))).toBe(true);
    expect(isReviewRequestLane(gh("is:pr user-review-requested:@me archived:false"))).toBe(true);
    expect(isReviewRequestLane(gh("team-review-requested:acme/payments is:open", ["delta", "github"]))).toBe(true);
    expect(isReviewRequestLane(gh("is:pr Review-Requested:@me"))).toBe(true);
    expect(isReviewRequestLane(DEFAULT_LANES.find((lane) => lane.id === "reviews")!)).toBe(true);
  });
  it("is false for reviewed-by lanes, though they share the reviews category", () => {
    const lane = gh("is:open is:pr reviewed-by:@me");
    expect(inferCategory(lane)).toBe("reviews");
    expect(isReviewRequestLane(lane)).toBe(false);
  });
  it("is false for a negated or empty qualifier, other lanes and Gitstream-only history", () => {
    expect(isReviewRequestLane(gh("is:open is:pr -review-requested:@me"))).toBe(false);
    expect(isReviewRequestLane(gh("is:open is:pr review-requested:"))).toBe(false);
    expect(isReviewRequestLane(gh("is:open is:pr author:@me"))).toBe(false);
    expect(isReviewRequestLane(gh("is:pr not-review-requested:@me"))).toBe(false);
    expect(isReviewRequestLane({ sources: ["gitstream"], gitstream: { reviewRequested: "@me" } })).toBe(false);
    expect(isReviewRequestLane({ sources: ["gitstream"], query: "review-requested:@me" })).toBe(false);
    expect(isReviewRequestLane(DEFAULT_LANES.find((lane) => lane.id === "mine")!)).toBe(false);
    expect(isReviewRequestLane({})).toBe(false);
  });
});

describe("parseAutoReviewSkills", () => {
  it("splits on commas, strips a typed trigger and removes duplicates", () => {
    expect(parseAutoReviewSkills(" code-review, /security-review ,$docs:review,code-review,, ")).toEqual({
      skills: ["code-review", "security-review", "docs:review"],
      invalid: [],
    });
  });
  it("is empty for an empty or non-string value", () => {
    expect(parseAutoReviewSkills("")).toEqual({ skills: [], invalid: [] });
    expect(parseAutoReviewSkills(undefined)).toEqual({ skills: [], invalid: [] });
  });
  it("reports names that are not skill names and keeps the rest", () => {
    expect(parseAutoReviewSkills("two words, ok, -dash, a/b")).toEqual({ skills: ["ok"], invalid: ["two words", "-dash", "a/b"] });
  });
  it("keeps at most 8 skills", () => {
    const parsed = parseAutoReviewSkills(Array.from({ length: 10 }, (_, i) => `s${i}`).join(","));
    expect(parsed.skills).toHaveLength(8);
    expect(parsed.invalid).toEqual(["s8", "s9"]);
  });
});

describe("parseAutoReviewModel", () => {
  it("is the BB default when empty", () => {
    expect(parseAutoReviewModel("")).toEqual({ model: null, error: "" });
    expect(parseAutoReviewModel("   ")).toEqual({ model: null, error: "" });
    expect(parseAutoReviewModel(undefined)).toEqual({ model: null, error: "" });
  });
  it("reads provider/model, where the model may hold slashes", () => {
    expect(parseAutoReviewModel("codex/gpt-5")).toEqual({ model: { providerId: "codex", model: "gpt-5" }, error: "" });
    expect(parseAutoReviewModel(" pi/anthropic/claude-fable-5-2 ")).toEqual({ model: { providerId: "pi", model: "anthropic/claude-fable-5-2" }, error: "" });
  });
  it("reads an optional reasoning level after a space", () => {
    expect(parseAutoReviewModel("pi/anthropic/claude-fable-5-2  medium")).toEqual({
      model: { providerId: "pi", model: "anthropic/claude-fable-5-2", reasoningLevel: "medium" },
      error: "",
    });
  });
  it("rejects malformed values with a reason and no model", () => {
    for (const value of ["gpt-5", "/gpt-5", "codex/", "codex//x", "codex/gpt 5 high", "co dex/gpt-5", "codex/gpt-5 hi!gh", "codex/$(rm)", "-p/x"]) {
      const parsed = parseAutoReviewModel(value);
      expect(parsed.model, value).toBeNull();
      expect(parsed.error, value).toMatch(/provider\/model/);
    }
  });
  it("maps to spawn fields with explicit provenance, or to nothing", () => {
    expect(modelSpawnFields(null)).toEqual({});
    expect(modelSpawnFields({ providerId: "pi", model: "a/b" })).toEqual({
      providerId: "pi",
      model: "a/b",
      executionInputSources: { providerId: "explicit", model: "explicit" },
    });
    expect(modelSpawnFields({ providerId: "pi", model: "a/b", reasoningLevel: "high" })).toEqual({
      providerId: "pi",
      model: "a/b",
      reasoningLevel: "high",
      executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit" },
    });
  });
});

describe("withExtraSkills", () => {
  it("leaves the prompt alone without extra skills", () => {
    expect(withExtraSkills("Review it.", [])).toBe("Review it.");
  });
  it("names the extra skills before the prompt", () => {
    expect(withExtraSkills("Review it.", ["sec"])).toBe("Before you start, also load and follow this installed skill: `sec`.\n\nReview it.");
    expect(withExtraSkills("Review it.", ["sec", "docs"])).toMatch(/^Before you start, also load and follow these installed skills: `sec`, `docs`\.\n\nReview it\.$/);
  });
});

const BASE = Date.parse("2026-12-10T12:00:00Z");
const pr = (n: number, over: Partial<AutoCandidate> = {}): AutoCandidate => ({
  key: `github:o/r#${n}`, kind: "pr", source: "github", draft: false, updatedAt: new Date(BASE + 60_000).toISOString(), ...over,
});
const select = (lanes: { baselineAt: number | null; items: AutoCandidate[] }[], seen: [string, AutoSeenStatus][] = [], skip: (item: AutoCandidate) => boolean = () => false, cap?: number) =>
  selectAutoReviews({ lanes, seen: new Map(seen), skip, ...(cap === undefined ? {} : { cap }) });

describe("autoReviewable", () => {
  it("is only GitHub and Delta pull requests", () => {
    expect(autoReviewable({ kind: "pr", source: "github" })).toBe(true);
    expect(autoReviewable({ kind: "pr", source: "delta" })).toBe(true);
    expect(autoReviewable({ kind: "pr", source: "gitstream" })).toBe(false);
    expect(autoReviewable({ kind: "issue", source: "github" })).toBe(false);
  });
});

describe("selectAutoReviews", () => {
  it("records a lane without a baseline and starts nothing", () => {
    const plan = select([{ baselineAt: null, items: [pr(1), pr(2, { draft: true }), pr(3, { kind: "issue" }), pr(4, { source: "gitstream" })] }]);
    expect(plan.spawn).toEqual([]);
    expect(plan.baseline).toEqual(["github:o/r#1", "github:o/r#2"]);
    expect(plan.markSeen).toEqual([]);
  });
  it("starts only keys that appear after the baseline", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1), pr(2), pr(3)] }], [["github:o/r#1", "seen"], ["github:o/r#2", "seen"]]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#3"]);
    expect(plan.baseline).toEqual([]);
  });
  it("matches seen keys case-insensitively", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1, { key: "github:O/R#1" })] }], [["github:o/r#1", "seen"]]);
    expect(plan.spawn).toEqual([]);
  });
  it("caps the starts and leaves the rest unrecorded for the next cycle", () => {
    const items = [1, 2, 3, 4, 5].map((n) => pr(n));
    const plan = select([{ baselineAt: BASE, items }]);
    expect(AUTO_REVIEW_CAP).toBe(3);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#1", "github:o/r#2", "github:o/r#3"]);
    expect(plan.deferred).toBe(2);
    expect(plan.markSeen).toEqual([]);
    const next = select([{ baselineAt: BASE, items }], plan.spawn.map((item) => [item.key, "seen"]));
    expect(next.spawn.map((item) => item.key)).toEqual(["github:o/r#4", "github:o/r#5"]);
    expect(next.deferred).toBe(0);
  });
  it("starts a PR once when two lanes hold it", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1)] }, { baselineAt: BASE, items: [pr(1), pr(2)] }]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#1", "github:o/r#2"]);
  });
  it("does not start a PR that a lane being baselined in the same cycle also holds", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1)] }, { baselineAt: null, items: [pr(1)] }]);
    expect(plan.spawn).toEqual([]);
    expect(plan.baseline).toEqual(["github:o/r#1"]);
  });
  it("records skipped items (hidden, out of focus, already reviewed) without starting them", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1), pr(2)] }], [], (item) => item.key.endsWith("#1"));
    expect(plan.markSeen).toEqual(["github:o/r#1"]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#2"]);
  });
  it("leaves drafts unrecorded, so they start once ready", () => {
    const draft = select([{ baselineAt: BASE, items: [pr(1, { draft: true })] }]);
    expect(draft).toEqual({ baseline: [], markSeen: [], spawn: [], deferred: 0 });
    expect(select([{ baselineAt: BASE, items: [pr(1)] }]).spawn).toHaveLength(1);
  });
  it("records, without starting, an unseen PR last updated before the lane's baseline", () => {
    const old = pr(1, { updatedAt: new Date(BASE - 86_400_000).toISOString() });
    const plan = select([{ baselineAt: BASE, items: [old, pr(2), pr(3, { updatedAt: "" })] }]);
    expect(plan.markSeen).toEqual(["github:o/r#1"]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#2", "github:o/r#3"]);
  });
  it("tries a key marked retry again, whatever its age, and never issues or Gitstream PRs", () => {
    const stale = pr(1, { updatedAt: new Date(BASE - 86_400_000).toISOString() });
    const plan = select([{ baselineAt: BASE, items: [stale, pr(2, { kind: "issue" }), pr(3, { source: "gitstream" })] }], [["github:o/r#1", "retry"]]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#1"]);
    expect(plan.markSeen).toEqual([]);
  });
  it("never starts a key whose auto review was started, also with its thread link gone", () => {
    const plan = select([{ baselineAt: BASE, items: [pr(1), pr(2)] }], [["github:o/r#1", "started"]]);
    expect(plan.spawn.map((item) => item.key)).toEqual(["github:o/r#2"]);
    expect(plan.markSeen).toEqual([]);
  });
});

describe("pruneAutoSeen", () => {
  const now = BASE;
  const days = (n: number) => new Date(now - n * 86_400_000).toISOString();
  it("drops keys recorded 30+ days ago that are in no lane, and keeps present ones", () => {
    const rows = [{ key: "a", at: days(40) }, { key: "b", at: days(40) }, { key: "c", at: days(2) }, { key: "d", at: "junk" }];
    expect(pruneAutoSeen(rows, new Set(["a"]), now).sort()).toEqual(["b", "d"]);
  });
  it("over the cap, drops the oldest absent keys only", () => {
    const rows = [{ key: "a", at: days(5) }, { key: "b", at: days(4) }, { key: "c", at: days(3) }, { key: "d", at: days(9) }];
    expect(pruneAutoSeen(rows, new Set(["d"]), now, 30, 2)).toEqual(["a", "b"]);
    expect(pruneAutoSeen(rows, new Set(["a", "b", "c", "d"]), now, 30, 2)).toEqual([]);
  });
});

describe("Review listed PRs", () => {
  const item = (n: number, extra: Partial<AutoCandidate> = {}): AutoCandidate => ({ key: `github:o/r#${n}`, kind: "pr", source: "github", draft: false, updatedAt: "", ...extra });
  const never = () => false;
  const NONE = new Map<string, AutoSeenStatus>();

  it("lists live PRs only: no drafts, issues, Gitstream PRs, skipped items or duplicates", () => {
    const items = [item(1), item(2, { draft: true }), item(3, { kind: "issue" }), item(4, { source: "gitstream" }), item(5), item(6, { source: "delta", key: "delta:a/m#6" }), item(1)];
    expect(listedReviewable(items, (candidate) => candidate.key === "github:o/r#5", NONE).map((candidate) => candidate.key)).toEqual(["github:o/r#1", "delta:a/m#6"]);
    expect(listedReviewable([], never, NONE)).toEqual([]);
  });

  it("leaves out a PR whose auto review was started, whatever the skip rule says; failed and baselined ones stay", () => {
    const seen = new Map<string, AutoSeenStatus>([["github:o/r#1", "started"], ["github:o/r#2", "seen"], ["github:o/r#3", "retry"]]);
    const items = [item(1, { key: "GitHub:O/R#1" }), item(2), item(3), item(4)];
    expect(listedReviewable(items, never, seen).map((candidate) => candidate.key)).toEqual(["github:o/r#2", "github:o/r#3", "github:o/r#4"]);
    expect(autoReviewStarted(seen, "GITHUB:o/r#1")).toBe(true);
    expect(autoReviewStarted(seen, "github:o/r#2")).toBe(false);
    expect(autoReviewStarted(seen, "github:o/r#3")).toBe(false);
    expect(autoReviewStarted(seen, "github:o/r#9")).toBe(false);
  });

  it("drops a queued PR whose auto review was started meanwhile", () => {
    const plan = planAutoQueue({
      queue: { rev: ["github:o/r#1", "github:o/r#2"] },
      lanes: new Map([["rev", { complete: true, items: [item(1), item(2)] }]]),
      skip: never, seen: new Map<string, AutoSeenStatus>([["github:o/r#1", "started"]]), taken: new Set(), budget: 3,
    });
    expect(plan.spawn.map((entry) => entry.key)).toEqual(["github:o/r#2"]);
    expect(plan.dropped).toBe(1);
  });

  it("starts up to the budget and keeps the rest queued in order", () => {
    const items = [1, 2, 3, 4, 5].map((n) => item(n));
    const plan = planAutoQueue({ queue: { rev: items.map((entry) => entry.key) }, lanes: new Map([["rev", { complete: true, items }]]), skip: never, seen: NONE, taken: new Set(), budget: 3 });
    expect(plan.spawn.map((entry) => entry.key)).toEqual(["github:o/r#1", "github:o/r#2", "github:o/r#3"]);
    expect(plan.keep).toEqual({ rev: ["github:o/r#4", "github:o/r#5"] });
    expect(plan.dropped).toBe(0);
    const none = planAutoQueue({ queue: plan.keep, lanes: new Map([["rev", { complete: true, items }]]), skip: never, seen: NONE, taken: new Set(), budget: 0 });
    expect(none.spawn).toEqual([]);
    expect(none.keep).toEqual(plan.keep);
  });

  it("drops a PR that left the lane, became a draft, is skipped, or starts in this cycle anyway", () => {
    const items = [item(2, { draft: true }), item(3), item(4), item(5)];
    const plan = planAutoQueue({
      queue: { rev: ["github:o/r#1", "github:o/r#2", "github:o/r#3", "github:o/r#4", "GitHub:o/r#5"] },
      lanes: new Map([["rev", { complete: true, items }]]),
      skip: (candidate) => candidate.key === "github:o/r#3",
      seen: NONE,
      taken: new Set(["github:o/r#4"]),
      budget: 3,
    });
    expect(plan.spawn.map((entry) => entry.key)).toEqual(["github:o/r#5"]);
    expect(plan.keep).toEqual({});
    expect(plan.dropped).toBe(4);
  });

  it("keeps a missing PR after a partial read, and drops the queue of a lane that is gone", () => {
    const partial = planAutoQueue({ queue: { rev: ["github:o/r#1"], gone: ["github:o/r#9"] }, lanes: new Map([["rev", { complete: false, items: [] }]]), skip: never, seen: NONE, taken: new Set(), budget: 3 });
    expect(partial.keep).toEqual({ rev: ["github:o/r#1"] });
    expect(partial.spawn).toEqual([]);
    expect(partial.dropped).toBe(1);
  });

  it("starts a PR queued in two lanes once", () => {
    const plan = planAutoQueue({
      queue: { a: ["github:o/r#1"], b: ["github:o/r#1", "github:o/r#2"] },
      lanes: new Map([["a", { complete: true, items: [item(1)] }], ["b", { complete: true, items: [item(1), item(2)] }]]),
      skip: never, seen: NONE, taken: new Set(), budget: 3,
    });
    expect(plan.spawn.map((entry) => entry.key)).toEqual(["github:o/r#1", "github:o/r#2"]);
    expect(plan.keep).toEqual({});
  });
});
