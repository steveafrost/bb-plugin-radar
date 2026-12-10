import { describe, expect, it, vi } from "vitest";
import { abortableSleep, settledOrAborted } from "../service-wait";

const within = async (promise: Promise<unknown>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([promise.then(() => "done"), new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); })]);
  clearTimeout(timer);
  return result;
};

describe("abortableSleep", () => {
  it("returns at once when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const onWake = vi.fn();
    expect(await within(abortableSleep(controller.signal, 30 * 60_000, onWake), 100)).toBe("done");
    // No timer was armed and no waker handed out.
    expect(onWake).not.toHaveBeenCalled();
  });

  it("ends on abort and clears its waker", async () => {
    const controller = new AbortController();
    let wake: (() => void) | undefined;
    const sleep = abortableSleep(controller.signal, 30 * 60_000, (next) => { wake = next; });
    expect(wake).toBeTypeOf("function");
    controller.abort();
    expect(await within(sleep, 100)).toBe("done");
    expect(wake).toBeUndefined();
  });

  it("ends when woken, and when the time is up", async () => {
    const controller = new AbortController();
    let wake: (() => void) | undefined;
    const sleep = abortableSleep(controller.signal, 30 * 60_000, (next) => { wake = next; });
    wake!();
    expect(await within(sleep, 100)).toBe("done");
    expect(await within(abortableSleep(controller.signal, 5), 500)).toBe("done");
    expect(await within(abortableSleep(controller.signal, 0), 100)).toBe("done");
  });
});

describe("settledOrAborted", () => {
  it("returns on abort while the work still runs, and swallows its late failure", async () => {
    const controller = new AbortController();
    let fail: (error: Error) => void = () => undefined;
    const work = new Promise<void>((_, reject) => { fail = reject; });
    const wait = settledOrAborted(controller.signal, work);
    controller.abort();
    expect(await within(wait, 100)).toBe("done");
    fail(new Error("late"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it("returns at once for an already aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await within(settledOrAborted(controller.signal, new Promise(() => undefined)), 100)).toBe("done");
    expect(await within(settledOrAborted(controller.signal, Promise.reject(new Error("x"))), 100)).toBe("done");
  });

  it("passes on the result and the failure of work that ends first", async () => {
    const controller = new AbortController();
    await expect(settledOrAborted(controller.signal, Promise.resolve(1))).resolves.toBeUndefined();
    await expect(settledOrAborted(controller.signal, Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });
});
