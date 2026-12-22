import React from "react";
import Link from "next/link";
import Image from "next/image";
import { FiTwitter, FiGithub, FiMessageCircle } from "react-icons/fi";
import { t } from "@/i18n";

const PRODUCT_LINKS = [
  { href: "/markets", label: t.nav.markets },
  { href: "/leaderboard", label: t.nav.leaderboard },
  { href: "/profile", label: t.nav.profile },
];

const RESOURCE_LINKS = [
  { href: "https://soroban.stellar.org/docs", label: t.footer.docs, external: true },
  { href: "https://github.com/Akanimoh12/Stellar-iPredict.git", label: "GitHub", external: true },
];

const LEGAL_LINKS = [
  { href: "#", label: t.footer.terms },
  { href: "#", label: t.footer.privacy },
];

const SOCIAL_LINKS = [
  { href: "https://x.com/iPredict_HQ", label: "Twitter", icon: FiTwitter },
  { href: "#", label: "Telegram", icon: FiMessageCircle },
  { href: "#", label: "Discord", icon: FiMessageCircle },
];

export default function Footer() {
  return (
    <footer className="border-t border-surface-border mt-auto">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12">
        {/* Grid columns */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-8 mb-10">
          {/* Product */}
          <div>
            <h4 className="text-sm font-semibold text-slate-200 mb-4">{t.footer.product}</h4>
            <ul className="space-y-3">
              {PRODUCT_LINKS.map((l) => (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    className="text-sm text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Resources */}
          <div>
            <h4 className="text-sm font-semibold text-slate-200 mb-4">{t.footer.resources}</h4>
            <ul className="space-y-3">
              {RESOURCE_LINKS.map((l) => (
                <li key={l.label}>
                  <a
                    href={l.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    {l.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          {/* Legal */}
          <div>
            <h4 className="text-sm font-semibold text-slate-200 mb-4">{t.footer.legal}</h4>
            <ul className="space-y-3">
              {LEGAL_LINKS.map((l) => (
                <li key={l.label}>
                  <a
                    href={l.href}
                    className="text-sm text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    {l.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          {/* Social */}
          <div>
            <h4 className="text-sm font-semibold text-slate-200 mb-4">{t.footer.social}</h4>
            <ul className="space-y-3">
              {SOCIAL_LINKS.map((l) => (
                <li key={l.label}>
                  <a
                    href={l.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 text-sm text-slate-500 hover:text-slate-300 transition-colors"
                  >
                    <l.icon className="w-4 h-4" />
                    {l.label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Bottom bar */}
        <div className="border-t border-surface-border pt-6 flex flex-col sm:flex-row items-center justify-between gap-4">
          <Link
            href="/"
            className="select-none transition-transform duration-200 hover:scale-105"
            aria-label={t.nav.logoLabel}
          >
            <Image
              src="/logo.png"
              alt="iPredict"
              width={36}
              height={36}
              className="rounded-lg"
            />
          </Link>
          <p className="text-sm text-slate-600">
            {t.footer.copyright(new Date().getFullYear())}
          </p>
        </div>
      </div>
    </footer>
  );
}
