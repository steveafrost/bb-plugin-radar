// A plugin update aborts each background service and gives start() a few seconds to return.
// Radar 0.5.7 kept waiting (a sleep bound to another signal, a listener added after the abort)
// and was left "degraded: service slack-context did not stop".
import { describe, expect, it } from "vitest";
import { boot, node, setState } from "./harness";

const REVIEWS = { id: "rev", title: "rev", sources: ["github"], query: "is:open is:pr review-requested:@me", category: "reviews" };
const stopsWithin = async (done: Promise<void>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([done.then(() => "stopped"), new Promise((resolve) => { timer = setTimeout(() => resolve("still running"), ms); })]);
  clearTimeout(timer);
  return result;
};
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("audit: background services stop on abort", () => {
  it("slack-context returns during its start delay", async () => {
    setState({ searches: [] });
    const { harness } = await boot({}, [REVIEWS]);
    const service = harness.runService("slack-context");
    await tick(20);
    service.controller.abort();
    expect(await stopsWithin(service.done, 1000)).toBe("stopped");
    await harness.dispose();
  });

  it("slack-context returns when it was aborted before it starts to wait", async () => {
    setState({ searches: [] });
    const { harness } = await boot({}, [REVIEWS]);
    const service = harness.runService("slack-context");
    // Aborted in the same tick as start(): every later wait sees an aborted signal.
    service.controller.abort();
    expect(await stopsWithin(service.done, 1000)).toBe("stopped");
    await harness.dispose();
  });

  it("poll returns while its first refresh still runs, and while it sleeps", async () => {
    setState({ searches: [{ match: "review-requested", nodes: [node("o/r", 1)] }], delayMs: 4000 });
    const slow = await boot({}, [REVIEWS]);
    const running = slow.harness.runService("poll");
    await tick(100);
    running.controller.abort();
    expect(await stopsWithin(running.done, 1000)).toBe("stopped");
    await slow.harness.dispose();

    setState({ searches: [{ match: "review-requested", nodes: [node("o/r", 1)] }] });
    const idle = await boot({}, [REVIEWS]);
    const sleeping = idle.harness.runService("poll");
    await idle.harness.callRpc("radar_refresh", null);
    await tick(50);
    sleeping.controller.abort();
    expect(await stopsWithin(sleeping.done, 1000)).toBe("stopped");
    await idle.harness.dispose();
  });
});
