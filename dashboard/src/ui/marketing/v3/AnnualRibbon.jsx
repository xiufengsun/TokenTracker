import React from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Download } from "lucide-react";
import { wrappedEvent } from "../../../lib/wrapped-events";

export function AnnualRibbon({ copy }) {
  return (
    <div
      className="flex min-h-9 items-center justify-center gap-2.5 border-b border-[color:var(--lv3-line)] bg-[color:var(--lv3-panel)] px-2 text-xs sm:gap-5 sm:text-[13px]"
      style={{ backgroundImage: "radial-gradient(ellipse 28rem 6rem at 50% 140%, var(--lv3-accent-faint), transparent)" }}
    >
      <Link
        to="/wrapped"
        onClick={() => wrappedEvent("create_click", "homepage")}
        className="group inline-flex min-h-[35px] items-center gap-1 font-medium text-white hover:text-[color:var(--lv3-glint)] focus-visible:underline sm:gap-2"
      >
        <svg aria-hidden="true" className="hidden size-4 text-[color:var(--lv3-glint)] sm:block" viewBox="0 0 16 16" fill="currentColor">
          <path d="M8 0C9 6 10 7 16 8 10 9 9 10 8 16 7 10 6 9 0 8 6 7 7 6 8 0Z" />
        </svg>
        {copy("landing.wrapped.create", { year: new Date().getFullYear() })}
        <ArrowUpRight aria-hidden size={15} className="shrink-0 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5 motion-safe:group-hover:-translate-y-0.5" />
      </Link>
      <span aria-hidden className="h-3 w-px bg-white/20" />
      <a
        href="#desktop-download"
        onClick={() => wrappedEvent("download_click", "homepage")}
        aria-label={copy("landing.v2.install.desktop_cta")}
        className="inline-flex min-h-[35px] items-center gap-1 text-[color:var(--lv3-accent-soft)] hover:text-white focus-visible:underline sm:gap-1.5"
      >
        <Download aria-hidden size={13} className="shrink-0" />
        <span className="sm:hidden">{copy("landing.wrapped.desktop")}</span>
        <span className="hidden sm:inline">{copy("landing.v2.install.desktop_cta")}</span>
      </a>
    </div>
  );
}
