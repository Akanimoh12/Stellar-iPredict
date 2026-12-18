import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import type { Bet, Market } from "@/types";

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock("@/hooks/useClaim", () => ({
  useClaim: () => ({
    submit: mocks.submit,
    loading: false,
    stage: "idle",
    error: null,
    reset: vi.fn(),
  }),
}));

vi.mock("@/hooks/useToast", () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

import BetHistory from "@/components/profile/BetHistory";

const bets = Array.from({ length: 12 }, (_, index) => {
  const market: Market = {
    id: index + 1,
    question: `Market ${index + 1}`,
    imageUrl: "",
    category: "Crypto",
    endTime: 0,
    totalYes: 100,
    totalNo: 100,
    resolved: false,
    outcome: false,
    cancelled: false,
    creator: "GTEST",
    betCount: 1,
  };
  const bet: Bet = { amount: 10, isYes: true, claimed: false };
  return { market, bet };
});

describe("BetHistory pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders ten bets per page with an announced range", () => {
    render(<BetHistory bets={bets} />);

    expect(screen.getAllByRole("row")).toHaveLength(11);
    expect(screen.getByText("Market 1")).toBeInTheDocument();
    expect(screen.queryByText("Market 11")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Showing 1 to 10 of 12 bets");
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("moves between pages and disables Next on the last page", () => {
    render(<BetHistory bets={bets} />);

    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    expect(screen.queryByText("Market 1")).not.toBeInTheDocument();
    expect(screen.getByText("Market 11")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Showing 11 to 12 of 12 bets");
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByText("Market 1")).toBeInTheDocument();
  });

  it("hides pagination for a single page", () => {
    render(<BetHistory bets={bets.slice(0, 3)} />);

    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Showing 1 to 3 of 3 bets");
  });
});
