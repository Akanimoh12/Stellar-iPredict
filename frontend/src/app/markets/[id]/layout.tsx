import type { Metadata } from "next";
import type { ReactNode } from "react";
import { getMarket } from "@/services/market";

interface MarketLayoutProps {
  children: ReactNode;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const marketId = Number(id);
  if (!Number.isSafeInteger(marketId) || marketId < 1) {
    return {
      title: "Market Not Found",
      description: "The requested prediction market could not be found.",
    };
  }

  try {
    const market = await getMarket(marketId);
    if (!market) {
      return {
        title: "Market Not Found",
        description: "The requested prediction market could not be found.",
      };
    }

    const title = `${market.question} | iPredict`;
    const description =
      `Predict the outcome of "${market.question}" on iPredict, the decentralized prediction market on Stellar.`;
    const images = market.imageUrl
      ? [{ url: market.imageUrl, alt: market.question }]
      : [{ url: "/logo.png", alt: "iPredict" }];

    return {
      title,
      description,
      openGraph: {
        title,
        description,
        images,
        type: "website",
        url: `/markets/${market.id}`,
      },
      twitter: {
        card: "summary_large_image",
        title,
        description,
        images,
      },
    };
  } catch {
    return {
      title: "Market | iPredict",
      description: "View this prediction market on iPredict.",
    };
  }
}

export default function MarketLayout({ children }: MarketLayoutProps) {
  return children;
}
