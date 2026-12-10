// Auto Review: a PR that newly appears in a "review requested" lane starts the same review
// thread the row's action starts, unattended. Pure rules live here so they are tested;
// server.ts owns the storage (plugin database), the spawn and the logging.
import { normKey } from "./hidden";
import type { Source } from "./lanes";

/** At most this many review threads are started per refresh cycle; the rest wait for the next one. */
export const AUTO_REVIEW_CAP = 3;
/** A key recorded this long ago is forgotten once its PR is in no eligible lane. */
export const AUTO_SEEN_STALE_DAYS = 30;
/** Hard cap on remembered keys (oldest absent ones go first). */
export const MAX_AUTO_SEEN = 5000;
export const MAX_AUTO_SKILLS = 8;

/** The same rule as `hostSkillFor` in review-skills.ts: an optional leading / or $, then a skill name. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * "code-review, /security-review" → valid, de-duplicated names in order, plus what was dropped.
 * Empty input means "use the Review workflows skill setting".
 */
export function parseAutoReviewSkills(value: unknown): { skills: string[]; invalid: string[] } {
  const skills: string[] = [];
  const invalid: string[] = [];
  if (typeof value !== "string") return { skills, invalid };
  for (const part of value.split(/[,\n]/)) {
    const raw = part.trim();
    if (raw === "") continue;
    const name = raw.replace(/^[/$]/, "");
    if (!SKILL_NAME.test(name) || name.length > 100) invalid.push(raw.slice(0, 60));
    else if (!skills.includes(name)) skills.push(name);
  }
  if (skills.length > MAX_AUTO_SKILLS) invalid.push(...skills.splice(MAX_AUTO_SKILLS));
  return { skills, invalid };
}

export type AutoReviewModel = { providerId: string; model: string; reasoningLevel?: string };

const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const REASONING = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

/**
 * The "Auto review · Model" setting: `provider/model`, optionally followed by a space and a
 * reasoning level, e.g. `pi/anthropic/claude-fable-5-2 medium`. The provider is everything
 * before the first slash (model ids may hold slashes themselves). Empty = BB default
 * (`model: null`); anything else that does not fit is an error with `model: null`, so the
 * caller warns and the review still starts on the BB default.
 */
export function parseAutoReviewModel(value: unknown): { model: AutoReviewModel | null; error: string } {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") return { model: null, error: "" };
  const bad = (why: string) => ({ model: null, error: `${why}; use provider/model, optionally followed by a reasoning level (e.g. pi/anthropic/claude-fable-5-2 medium)` });
  const parts = text.split(/\s+/);
  if (parts.length > 2) return bad("too many parts");
  const [target, reasoningLevel] = parts as [string, string | undefined];
  const slash = target.indexOf("/");
  if (slash <= 0) return bad("no provider before a slash");
  const providerId = target.slice(0, slash);
  const model = target.slice(slash + 1);
  if (!PROVIDER.test(providerId)) return bad("invalid provider id");
  if (!MODEL.test(model) || model.endsWith("/") || model.includes("//")) return bad("invalid model id");
  if (reasoningLevel !== undefined && !REASONING.test(reasoningLevel)) return bad("invalid reasoning level");
  return { model: { providerId, model, ...(reasoningLevel === undefined ? {} : { reasoningLevel }) }, error: "" };
}

/**
 * The execution fields of a `bb.sdk.threads.spawn` request for a parsed model. Each field is
 * marked "explicit" in executionInputSources, as the composer does for what the user picked:
 * the server drops a providerId/model without a source and uses the project defaults.
 */
export function modelSpawnFields(model: AutoReviewModel | null): Record<string, unknown> {
  if (model === null) return {};
  return {
    providerId: model.providerId,
    model: model.model,
    ...(model.reasoningLevel === undefined ? {} : { reasoningLevel: model.reasoningLevel }),
    executionInputSources: {
      providerId: "explicit",
      model: "explicit",
      ...(model.reasoningLevel === undefined ? {} : { reasoningLevel: "explicit" }),
    },
  };
}

/**
 * Pi honours one leading skill mention, so the first skill is sent as the mention and the
 * others are named in the prompt. Returns the prompt unchanged when there are no others.
 */
export function withExtraSkills(prompt: string, extra: readonly string[]): string {
  if (extra.length === 0) return prompt;
  const names = extra.map((name) => `\`${name}\``).join(", ");
  return `Before you start, also load and follow ${extra.length === 1 ? "this installed skill" : "these installed skills"}: ${names}.\n\n${prompt}`;
}

export type AutoCandidate = { key: string; kind: "pr" | "issue"; source: Source; draft: boolean; updatedAt: string };

/** Only live pull requests: Gitstream is read-only history and issues are triaged, not reviewed. */
export function autoReviewable(item: { kind: "pr" | "issue"; source: Source }): boolean {
  return item.kind === "pr" && (item.source === "github" || item.source === "delta");
}

/**
 * What Radar remembers about a PR key, in the `auto_review_seen` table.
 *
 * - "seen": handled without a thread (listed at the baseline, hidden, outside the focus, reviewed
 *   by hand, or given up on). A new-arrival review never starts for it; "Review listed PRs" still can.
 * - "retry": its one spawn failed; the next cycle tries it once more.
 * - "started": Radar started an auto review thread for it. Nothing automatic starts another,
 *   also after that thread is archived or deleted and the row's link is gone.
 */
export type AutoSeenStatus = "seen" | "retry" | "started";

/**
 * The one "already auto-reviewed" check, shared by new arrivals, "Review listed PRs" and its
 * queue. It reads the durable record, not the row's thread link, which goes away with the thread.
 */
export function autoReviewStarted(seen: ReadonlyMap<string, AutoSeenStatus>, key: string): boolean {
  return seen.get(normKey(key)) === "started";
}

/**
 * What one cycle does with the items of the eligible lanes.
 *
 * - A lane with no baseline yet (`baselineAt === null`: first enable, a new or edited lane,
 *   first run with no stored state) only records its keys: the backlog is never reviewed.
 * - In a baselined lane an unseen key starts a review, unless `skip` says no (hidden, outside
 *   the focus, already has a thread) or it was last updated before the lane's baseline (an old
 *   PR that slid into the lane's page as others left); those are recorded as seen instead.
 * - Drafts are left alone, unrecorded, so they start a review once they are ready.
 * - A key marked "retry" (its one failed spawn) is tried again.
 * - At most `cap` start per cycle; the rest stay unrecorded and wait for the next cycle.
 */
export function selectAutoReviews<T extends AutoCandidate>(input: {
  lanes: readonly { baselineAt: number | null; items: readonly T[] }[];
  seen: ReadonlyMap<string, AutoSeenStatus>;
  skip: (item: T) => boolean;
  cap?: number;
}): { baseline: string[]; markSeen: string[]; spawn: T[]; deferred: number } {
  const cap = input.cap ?? AUTO_REVIEW_CAP;
  const baseline = new Set<string>();
  for (const lane of input.lanes) {
    if (lane.baselineAt !== null) continue;
    for (const item of lane.items) if (autoReviewable(item) && !input.seen.has(normKey(item.key))) baseline.add(normKey(item.key));
  }
  const markSeen = new Set<string>();
  const picked = new Map<string, T>();
  let deferred = 0;
  for (const lane of input.lanes) {
    if (lane.baselineAt === null) continue;
    for (const item of lane.items) {
      if (!autoReviewable(item)) continue;
      const key = normKey(item.key);
      const status = input.seen.get(key);
      if (status === "seen" || autoReviewStarted(input.seen, key) || baseline.has(key) || markSeen.has(key) || picked.has(key)) continue;
      if (input.skip(item)) {
        markSeen.add(key);
        continue;
      }
      if (item.draft) continue;
      if (status === undefined) {
        const updated = Date.parse(item.updatedAt);
        if (Number.isFinite(updated) && updated < lane.baselineAt) {
          markSeen.add(key);
          continue;
        }
      }
      if (picked.size < cap) picked.set(key, item);
      else deferred++;
    }
  }
  return { baseline: [...baseline], markSeen: [...markSeen], spawn: [...picked.values()], deferred };
}

/**
 * "Review listed PRs": what a lane's one-time action may queue. Live PRs that are not drafts
 * and that `skip` does not rule out (hidden, outside the focus, already has a thread, already
 * queued), and for which `seen` records no started auto review. A PR whose spawn failed
 * ("retry", or given up on) stays in.
 */
export function listedReviewable<T extends AutoCandidate>(items: readonly T[], skip: (item: T) => boolean, seen: ReadonlyMap<string, AutoSeenStatus>): T[] {
  const picked = new Map<string, T>();
  for (const item of items) {
    if (!autoReviewable(item) || item.draft || autoReviewStarted(seen, item.key) || skip(item)) continue;
    if (!picked.has(normKey(item.key))) picked.set(normKey(item.key), item);
  }
  return [...picked.values()];
}

/**
 * One cycle's share of the queues that "Review listed PRs" filled (lane id → item keys, in order).
 *
 * - A queue whose lane is gone or no longer eligible (`lanes` has no entry) is dropped.
 * - A key whose PR left the lane is dropped, but only after a full read of the lane: a failed
 *   or partial read keeps it for the next cycle.
 * - A key whose PR is now a draft, or that `skip` rules out (hidden, outside the focus, has a
 *   thread from a manual review), is dropped. So is one that starts in this cycle anyway (`taken`)
 *   and one whose auto review `seen` records as started.
 * - Up to `budget` of the rest start now; the others stay queued, in order.
 */
export function planAutoQueue<T extends AutoCandidate>(input: {
  queue: Readonly<Record<string, readonly string[]>>;
  lanes: ReadonlyMap<string, { complete: boolean; items: readonly T[] }>;
  skip: (item: T) => boolean;
  seen: ReadonlyMap<string, AutoSeenStatus>;
  taken: ReadonlySet<string>;
  budget: number;
}): { spawn: T[]; keep: Record<string, string[]>; dropped: number } {
  const spawn: T[] = [];
  const keep: Record<string, string[]> = {};
  const handled = new Set(input.taken);
  let dropped = 0;
  for (const [laneId, keys] of Object.entries(input.queue)) {
    const lane = input.lanes.get(laneId);
    if (lane === undefined) {
      dropped += keys.length;
      continue;
    }
    const byKey = new Map(lane.items.map((item) => [normKey(item.key), item]));
    const rest: string[] = [];
    for (const raw of keys) {
      const key = normKey(raw);
      const item = byKey.get(key);
      if (handled.has(key) || autoReviewStarted(input.seen, key)) dropped++;
      else if (item === undefined) {
        if (lane.complete) dropped++;
        else rest.push(raw);
      } else if (!autoReviewable(item) || item.draft || input.skip(item)) dropped++;
      else if (spawn.length < input.budget) {
        spawn.push(item);
        handled.add(key);
      } else {
        rest.push(raw);
        handled.add(key);
      }
    }
    if (rest.length > 0) keep[laneId] = rest;
  }
  return { spawn, keep, dropped };
}

/**
 * Keys to forget: recorded more than `staleDays` ago and now in no eligible lane, then the
 * oldest absent ones over `max`. A key still on the board is never dropped, so it cannot start a second review.
 */
export function pruneAutoSeen(
  rows: readonly { key: string; at: string }[],
  present: ReadonlySet<string>,
  now: number,
  staleDays = AUTO_SEEN_STALE_DAYS,
  max = MAX_AUTO_SEEN,
): string[] {
  const drop: string[] = [];
  const absent: { key: string; at: number }[] = [];
  for (const row of rows) {
    if (present.has(row.key)) continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || now - at > staleDays * 86_400_000) drop.push(row.key);
    else absent.push({ key: row.key, at });
  }
  const over = rows.length - drop.length - max;
  if (over > 0) drop.push(...absent.sort((a, b) => a.at - b.at).slice(0, over).map((row) => row.key));
  return drop;
}
