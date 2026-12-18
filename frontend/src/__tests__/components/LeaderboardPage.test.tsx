import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import type { PlayerStats } from "@/types";

const mocks = vi.hoisted(() => ({
  refetch: vi.fn(),
}));

let leaderboardState: {
  data: PlayerStats[];
  loading: boolean;
  error: string | null;
  refetch: () => void;
} = {
  data: [],
  loading: false,
  error: null,
  refetch: mocks.refetch,
};

vi.mock("@/hooks/useLeaderboard", () => ({
  useLeaderboard: () => leaderboardState,
}));

vi.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({ publicKey: "GTEST" }),
}));

vi.mock("@/components/leaderboard/LeaderboardTabs", () => ({
  default: ({
    onTabChange,
  }: {
    onTabChange: (tab: string) => void;
  }) => (
    <button onClick={() => onTabChange("most_active")}>Switch to Most Active</button>
  ),
}));

vi.mock("@/components/leaderboard/LeaderboardTable", () => ({
  default: ({ players }: { players: PlayerStats[] }) => (
    <div data-testid="leaderboard-table">{players.length} players</div>
  ),
}));

import LeaderboardPage from "@/app/leaderboard/page";

const player: PlayerStats = {
  address: "GTEST",
  displayName: "alice",
  points: 100,
  totalBets: 4,
  wonBets: 2,
  lostBets: 2,
  winRate: 50,
};

describe("LeaderboardPage states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    leaderboardState = {
      data: [],
      loading: false,
      error: null,
      refetch: mocks.refetch,
    };
  });

  it("shows a tab-specific empty state with refresh", () => {
    render(<LeaderboardPage />);

    expect(screen.getByText("No rankings yet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(mocks.refetch).toHaveBeenCalledOnce();
  });

  it("shows a tab-specific error state with retry", () => {
    leaderboardState = {
      data: [],
      loading: false,
      error: "RPC unavailable",
      refetch: mocks.refetch,
    };

    render(<LeaderboardPage />);

    expect(screen.getByText("Top predictors unavailable")).toBeInTheDocument();
    expect(screen.getByText(/RPC unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.refetch).toHaveBeenCalledOnce();
  });

  it("changes the empty message when the tab changes", () => {
    render(<LeaderboardPage />);

    fireEvent.click(screen.getByRole("button", { name: "Switch to Most Active" }));

    expect(screen.getByText("No activity yet")).toBeInTheDocument();
  });

  it("renders the table when rankings are available", () => {
    leaderboardState = {
      data: [player],
      loading: false,
      error: null,
      refetch: mocks.refetch,
    };

    render(<LeaderboardPage />);

    expect(screen.getByTestId("leaderboard-table")).toHaveTextContent("1 players");
  });
});
