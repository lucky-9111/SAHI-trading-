import { describe, expect, it } from "vitest";
import { type BasketItem, expiryLabel, strategyName } from "./BasketPanel";

const leg = (side: "BUY" | "SELL", kind: "CE" | "PE", strike: number, lots = 1, expiry = "2026-12-08"): BasketItem =>
  ({ side, lots, c: { symbol: `NIFTY${strike}${kind}${expiry}`, exchange: "NFO", lot_size: 65, ltp: "100", strike: String(strike), kind, expiry } });

describe("basket names, as the SAHI app titles them", () => {
  it("names the usual strategies", () => {
    expect(strategyName([leg("BUY", "CE", 25650)])).toBe("Long Call");
    expect(strategyName([leg("SELL", "CE", 25550), leg("SELL", "PE", 25600)])).toBe("Short Strangle");
    expect(strategyName([leg("BUY", "CE", 25550), leg("BUY", "PE", 25650)])).toBe("Long Strangle");
    expect(strategyName([leg("BUY", "CE", 25500), leg("SELL", "CE", 25700)])).toBe("Bull Call Spread");
    expect(strategyName([leg("SELL", "CE", 25700), leg("SELL", "PE", 25500), leg("BUY", "CE", 26000), leg("BUY", "PE", 25200)])).toBe("Iron Condor");
  });
  it("calls anything else a plain basket (\"NIFTY50 basket\")", () => {
    expect(strategyName([leg("SELL", "CE", 25700), leg("SELL", "PE", 25700), leg("BUY", "PE", 26000), leg("BUY", "PE", 25500)])).toBe("basket");
    expect(strategyName([leg("SELL", "CE", 25550), leg("SELL", "PE", 25600, 2)])).toBe("basket");
    expect(strategyName([])).toBe("basket");
  });
  it("writes the expiry with a two-digit day", () => {
    expect(expiryLabel("2026-12-08")).toBe("08 Dec");
  });
});
