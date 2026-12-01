import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RETRY_DELAYS, useCandles } from "./useCandles";

const reply = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("useCandles", () => {
  it("retries a rate-limited load until the chart arrives", async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => reply(429, { detail: "Angel One rate limit hit, retry in a few seconds" }))
      .mockImplementationOnce(() => reply(429, { detail: "Angel One rate limit hit, retry in a few seconds" }))
      .mockImplementationOnce(() => reply(200, { candles: [1, 2, 3] }));
    const { result } = renderHook(() => useCandles<{ candles: number[] }>("LALPATHLAB", "NSE", "1w"));
    await flush();
    expect(result.current.retrying).toBe(true);
    expect(result.current.error).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_DELAYS[0]); });
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_DELAYS[1]); });
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.current.data?.candles).toEqual([1, 2, 3]);
    expect(result.current.loading).toBe(false);
  });

  it("shows other errors at once, without retrying", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => reply(404, { detail: "Unknown instrument" }));
    const { result } = renderHook(() => useCandles("NOPE", "NSE", "1d"));
    await flush();
    expect(result.current.error).toBe("Unknown instrument");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
