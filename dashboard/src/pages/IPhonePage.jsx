import React from "react";
import { ArrowUpRight } from "lucide-react";
import { copy, getCopyLocale } from "../lib/copy";
import { isLocalDashboardHost } from "../lib/host-mode";
import { IPhoneShowcase } from "../ui/iphone/IPhoneShowcase.jsx";

export default function IPhonePage({ animate }) {
  const lang = getCopyLocale().startsWith("zh") ? "#zh" : "";
  const home = isLocalDashboardHost() ? "/landing" : "/";
  return (
    <div className="tt-iphone-page font-oai antialiased">
      <header>
        <a href={home} className="tt-iphone-home">
          <img className="hidden sm:block" src="/token-tracker-bolt.svg" width="19" height="20" alt="" />
          <span className="hidden sm:block">{copy("landing.meta.og_site_name")}</span>
          <img className="rounded-md sm:hidden" src="/iphone-app/icon.webp" width="28" height="28" alt="" />
          <span className="sm:hidden">{copy("landing.v2.install.os_iphone")}</span>
        </a>
        <a href={home}>{copy("iphone.desktop")} <ArrowUpRight size={15} aria-hidden /></a>
      </header>
      <main>
        <IPhoneShowcase source="page" animate={animate} />
      </main>
      <footer>
        <p>{copy("iphone.free_sync")}</p>
        <nav>
          <a href={`/iphone-support.html${lang}`}>{copy("legal.nav.support")}</a>
          <a href={`/iphone-privacy.html${lang}`}>{copy("landing.v2.nav.privacy")}</a>
        </nav>
      </footer>
    </div>
  );
}
