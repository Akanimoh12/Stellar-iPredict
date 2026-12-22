import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";

const mocks = vi.hoisted(() => ({
  createMarket: vi.fn(),
  showToast: vi.fn(),
  signTransaction: vi.fn(),
}));

vi.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({
    publicKey: "GTESTWALLET",
    signTransaction: mocks.signTransaction,
  }),
}));

vi.mock("@/hooks/useToast", () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

vi.mock("@/services/market", () => ({
  createMarket: mocks.createMarket,
}));

import CreateMarketForm from "@/components/admin/CreateMarketForm";

describe("CreateMarketForm image URL validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMarket.mockResolvedValue({ success: true });
  });

  it("shows an error and blocks submission for a non-allowlisted URL", () => {
    render(<CreateMarketForm />);

    fireEvent.change(screen.getByPlaceholderText("Will Bitcoin reach $100K by end of 2025?"), {
      target: { value: "Will Bitcoin reach $100K?" },
    });
    fireEvent.change(screen.getByPlaceholderText("https://images.unsplash.com/market-image.png"), {
      target: { value: "http://images.unsplash.com/a.png" },
    });

    expect(screen.getByRole("alert")).toHaveTextContent("must use HTTPS");
    expect(screen.getByRole("button", { name: "Create Market" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Create Market" }));
    expect(mocks.createMarket).not.toHaveBeenCalled();
  });

  it("submits an HTTPS URL from an allowlisted host", async () => {
    render(<CreateMarketForm />);

    fireEvent.change(screen.getByPlaceholderText("Will Bitcoin reach $100K by end of 2025?"), {
      target: { value: "Will Bitcoin reach $100K?" },
    });
    fireEvent.change(screen.getByPlaceholderText("https://images.unsplash.com/market-image.png"), {
      target: { value: "https://images.unsplash.com/a.png?w=640" },
    });

    const submit = screen.getByRole("button", { name: "Create Market" });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => {
      expect(mocks.createMarket).toHaveBeenCalledWith(
        "GTESTWALLET",
        "Will Bitcoin reach $100K?",
        "https://images.unsplash.com/a.png?w=640",
        "Crypto",
        86400,
        mocks.signTransaction
      );
    });
  });
});
