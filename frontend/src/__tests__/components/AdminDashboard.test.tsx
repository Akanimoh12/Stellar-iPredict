import React from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const m = vi.hoisted(() => ({
  signTransaction: vi.fn(),
  getMarkets: vi.fn(),
  getAccumulatedFees: vi.fn(),
  createMarket: vi.fn(),
  resolveMarket: vi.fn(),
  cancelMarket: vi.fn(),
  withdrawFees: vi.fn(),
  addResolver: vi.fn(),
  removeResolver: vi.fn(),
  addFeeRecipient: vi.fn(),
  wallet: { publicKey: "GADMIN", connected: true },
}));

vi.mock("@/hooks/useWallet", () => ({
  useWallet: () => ({ ...m.wallet, signTransaction: m.signTransaction }),
}));
vi.mock("@/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/services/market", () => m);
vi.mock("@/config/network", () => ({ ADMIN_PUBLIC_KEY: "GADMIN" }));
vi.mock("@/components/wallet/WalletConnect", () => ({ default: () => <div>connect wallet</div> }));

import AdminPage from "@/app/admin/page";
import CreateMarketForm from "@/components/admin/CreateMarketForm";
import PlatformStats from "@/components/admin/PlatformStats";
import ResolveMarketPanel from "@/components/admin/ResolveMarketPanel";

const market = {
  id: 7,
  question: "Will it rain?",
  imageUrl: "",
  category: "Crypto",
  endTime: Math.floor(Date.now() / 1000) - 60,
  totalYes: 10,
  totalNo: 5,
  resolved: false,
  outcome: false,
  cancelled: false,
  creator: "GCREATOR",
  betCount: 1,
};

beforeAll(() => {
  // jsdom has no modal dialog support.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  m.wallet = { publicKey: "GADMIN", connected: true };
  m.getMarkets.mockResolvedValue([market]);
  m.getAccumulatedFees.mockResolvedValue(12.5);
  for (const write of [m.createMarket, m.cancelMarket, m.withdrawFees, m.addResolver, m.removeResolver, m.addFeeRecipient]) {
    write.mockResolvedValue({ success: true });
  }
});

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const dialog = () => screen.getByRole("alertdialog");

describe("cancel market confirmation (#866)", () => {
  it("sends nothing until confirmed", async () => {
    render(<ResolveMarketPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(dialog()).toHaveTextContent("Will it rain?");
    expect(m.cancelMarket).not.toHaveBeenCalled();

    click("Keep market");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(m.cancelMarket).not.toHaveBeenCalled();

    click("Cancel");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel market" }));
    await waitFor(() => expect(m.cancelMarket).toHaveBeenCalledWith("GADMIN", 7, m.signTransaction));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("dismisses without sending when the dialog closes itself (Escape)", async () => {
    render(<ResolveMarketPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const open = dialog() as HTMLDialogElement;
    open.open = false;
    fireEvent(open, new Event("close"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(m.cancelMarket).not.toHaveBeenCalled();
  });
});

describe("resolver actions (#866, #864)", () => {
  const typeResolver = async () => {
    render(<PlatformStats />);
    fireEvent.change(await screen.findByPlaceholderText("G... resolver public key"), {
      target: { value: " GRESOLVER " },
    });
  };

  it("removes only after confirmation", async () => {
    await typeResolver();
    click("Remove Resolver");
    expect(dialog()).toHaveTextContent("GRESOLVER");
    click("Keep resolver");
    expect(m.removeResolver).not.toHaveBeenCalled();

    click("Remove Resolver");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Remove resolver" }));
    await waitFor(() =>
      expect(m.removeResolver).toHaveBeenCalledWith("GADMIN", "GRESOLVER", m.signTransaction),
    );
    expect(await screen.findByText("Done!")).toBeInTheDocument();
  });

  it("adds without confirmation and reports a rejection", async () => {
    m.addResolver.mockResolvedValue({ success: false, error: "NotAdmin" });
    await typeResolver();
    click("Add Resolver");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(await screen.findByText("NotAdmin")).toBeInTheDocument();
  });

  it("adds a fee recipient", async () => {
    render(<PlatformStats />);
    fireEvent.change(await screen.findByPlaceholderText("G... fee recipient public key"), {
      target: { value: "GFEE" },
    });
    click("Add Fee Recipient");
    expect(await screen.findByText("Fee recipient added!")).toBeInTheDocument();
    expect(m.addFeeRecipient).toHaveBeenCalledWith("GADMIN", "GFEE", m.signTransaction);
  });

  it("keeps the withdraw result across the refresh it triggers", async () => {
    render(<PlatformStats />);
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(m.getAccumulatedFees).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Fees withdrawn!")).toBeVisible();
    expect(m.withdrawFees).toHaveBeenCalledWith("GADMIN", "GADMIN", m.signTransaction);
  });
});

describe("custom duration (#867)", () => {
  const submit = (hours: string) => {
    render(<CreateMarketForm />);
    fireEvent.change(screen.getByPlaceholderText(/Bitcoin/), { target: { value: "Q?" } });
    click("Custom");
    fireEvent.change(screen.getByLabelText("Custom duration in hours"), { target: { value: hours } });
    click("Create Market");
  };

  it.each(["", "0", "-5", "1.5", "abc", "8761"])("rejects %j", (hours) => {
    submit(hours);
    expect(screen.getByText("Duration must be a whole number of hours from 1 to 8760")).toBeInTheDocument();
    expect(m.createMarket).not.toHaveBeenCalled();
  });

  it.each([["1", 3600], ["8760", 31_536_000]])("accepts %s hours", async (hours, seconds) => {
    submit(hours);
    await waitFor(() => expect(m.createMarket).toHaveBeenCalled());
    expect(m.createMarket.mock.calls[0][4]).toBe(seconds);
  });
});

describe("admin page gate (#865)", () => {
  it.each([
    [{ publicKey: "", connected: false }, "connect wallet"],
    [{ publicKey: "GOTHER", connected: true }, "Access Denied"],
  ])("hides admin actions for %j", (wallet, text) => {
    m.wallet = wallet;
    render(<AdminPage />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText("Create and manage prediction markets")).not.toBeInTheDocument();
    cleanup();
  });
});
