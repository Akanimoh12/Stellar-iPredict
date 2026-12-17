import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import TxProgress from "@/components/ui/TxProgress";

describe("TxProgress", () => {
  it("links a confirmed transaction to the active network explorer", () => {
    render(<TxProgress step="confirmed" hash="abc123" />);

    const link = screen.getByRole("link", { name: "View transaction in Stellar Expert" });
    expect(link).toHaveAttribute(
      "href",
      "https://stellar.expert/explorer/public/tx/abc123"
    );
    expect(link).toHaveAttribute("target", "_blank");
  });
});
