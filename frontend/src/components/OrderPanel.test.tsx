import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.fn();
vi.mock("../services/api", () => ({ api: (...a: unknown[]) => api(...a) }));
vi.mock("../contexts/AuthContext", () => ({ useAuth: () => ({ accountId: 1, refreshAccounts: async () => {} }) }));
vi.mock("../utils/liveSocket", () => ({ useLiveTick: () => ({ tick: { ltp: 1000 }, fresh: true }) }));

import OrderPanel from "./OrderPanel";

const preview = {
  ltp: "1000.00", market_open: true, entry_price: "990.00", suggested_quantity: null, quantity: 10, max_risk_amount: "5000.00",
  balance: "1000000.00", errors: [], warnings: [], order_value: "9900.00", required_funds: "9912.40", entry_charges: "12.40",
  risk_per_share: "20.00", total_risk: "200.00", market: { is_open: true }, after_hours_mode: "REJECT", market_closed_block: null,
  auto: { order_type: "LIMIT", waits_for: "FALL" },
};

describe("OrderPanel auto trade", () => {
  beforeEach(() => {
    api.mockReset();
    api.mockImplementation(async (path: string, init?: { json?: Record<string, unknown> }) => {
      if (path === "/api/strategies") return [{ id: 1, name: "Manual" }];
      if (path.endsWith("/orders/preview")) return preview;
      if (path.endsWith("/orders")) return { id: 7, status: "OPEN", side: "BUY", quantity: init?.json?.quantity, filled_quantity: 0,
                                             order_type: "LIMIT", limit_price: "990.00", trigger_price: null, exec_price: null, reject_reason: null };
      throw new Error(`unexpected ${path}`);
    });
  });

  it("asks for entry, quantity and stop loss, explains the plan and sends an AUTO order", async () => {
    render(<OrderPanel symbol="RELIANCE" exchange="NSE" />);
    fireEvent.click(screen.getByRole("button", { name: /Auto trade/ }));
    expect(screen.getByRole("switch", { name: "Take Profit" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Stop Loss" })).toBeNull();        // always on in auto mode
    const place = screen.getByRole("button", { name: "Set auto buy" }) as HTMLButtonElement;
    expect(place.disabled).toBe(true);
    expect(screen.getByText(/Enter your entry price, quantity and stop loss/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Entry price"), { target: { value: "990" } });
    fireEvent.change(screen.getByLabelText("Stop loss price"), { target: { value: "970" } });
    expect(screen.getByText(/Buys when the price falls to ₹990/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/max loss about/)).toBeTruthy());
    expect(screen.getByText(/Keeps watching every trading day/)).toBeTruthy();         // GTT by default for delivery

    await waitFor(() => expect(place.disabled).toBe(false));
    fireEvent.click(place);
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Auto order #7 is set: it will buy 10 .* falls to ₹990/));
    const sent = api.mock.calls.find(([p]) => p === "/api/accounts/1/orders")![1].json;
    expect(sent).toMatchObject({ order_type: "AUTO", limit_price: "990", stop_loss: "970", quantity: 10, validity: "GTT", side: "BUY" });
    expect(sent.trigger_price).toBeUndefined();
  });

  it("explains a breakout entry above the current price", () => {
    render(<OrderPanel symbol="RELIANCE" exchange="NSE" />);
    fireEvent.click(screen.getByRole("button", { name: /Auto trade/ }));
    fireEvent.change(screen.getByLabelText("Entry price"), { target: { value: "1015" } });
    expect(screen.getByText(/Buys when the price rises to ₹1,015/)).toBeTruthy();
  });
});

describe("OrderPanel from the chart's (+)", () => {
  beforeEach(() => {
    api.mockReset();
    api.mockImplementation(async (path: string) => (path === "/api/strategies" ? [{ id: 1, name: "Manual" }] : preview));
  });

  it("opens a stop (trigger) order at the tapped price", () => {
    render(<OrderPanel symbol="RELIANCE" exchange="NSE" initialType="SL-M" initialPrice={1012.5} />);
    expect((screen.getByLabelText("Trigger price") as HTMLInputElement).value).toBe("1012.50");
    expect(screen.queryByLabelText("Limit price")).toBeNull();
  });

  it("opens a limit order at the tapped price", () => {
    render(<OrderPanel symbol="RELIANCE" exchange="NSE" initialSide="SELL" initialType="LIMIT" initialPrice={987} />);
    expect((screen.getByLabelText("Limit price") as HTMLInputElement).value).toBe("987.00");
  });
});
