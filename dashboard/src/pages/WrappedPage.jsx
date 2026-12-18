import React, { useEffect, useMemo, useRef, useState } from "react";
import { listenToFilm, wrappedEvent } from "../lib/wrapped-events";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { normalizeResolvedLocale } from "../lib/locale";
import { createWrappedLinks, supportsWrappedLinks } from "../lib/wrapped-links";
import { useLocale } from "../hooks/useLocale.js";
import { useWrappedReport, useWrappedSource } from "../hooks/use-wrapped-report";
import { copy } from "../lib/copy";
import "./wrapped-loading.css";

export default function WrappedPage() {
  const source = useWrappedSource();
  const { search } = useLocation();
  // A new browser may have no WebView cookies. Do not substitute this
  // computer's local queue for the synced account the user requested.
  if (source.scope === "local" && new URLSearchParams(search).get("scope") === "account") {
    return <Navigate to={`/login?next=${encodeURIComponent("/wrapped" + search)}`} replace />;
  }
  return <WrappedViewer key={source.owner + search} source={source} search={search} />;
}

function WrappedViewer({ source, search }) {
  const navigate = useNavigate();
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const back = () => navigate(query.get("from") === "achievements" ? "/achievements" : "/dashboard");
  const initialYear = useMemo(() => {
    const raw = query.get("year");
    const parsed = raw ? Number(raw) : null;
    const inRange = Number.isInteger(parsed) && !(parsed < 2000) && !(2100 < parsed);
    return inRange ? parsed : null;
  }, [query]);

  const [selectedYear, setSelectedYear] = useState(initialYear);
  const [localOnly, setLocalOnly] = useState(source.localHost && query.get("scope") === "local");
  const { resolvedLocale } = useLocale();
  const lang = query.get("lang") ? normalizeResolvedLocale(query.get("lang")) : resolvedLocale;
  const handle = query.get("handle") || "";
  const startAtAward = query.get("scene") === "6";
  const { summary: data, html, status, scope, retry, error } = useWrappedReport(source, {
    year: selectedYear, localOnly, lang, handle, startAtAward,
  });
  const frame = useRef(null);
  const tracked = useRef(null);
  useEffect(() => {
    if (frame.current) return listenToFilm(frame.current, false);
  }, [status, data?.year]);

  if (status === "loading") {
    return (
      <div className="tt-wrapped-loading">
        <div className="tt-wrapped-loader-stage" aria-hidden="true">
          <div className="tt-wrapped-loader-halo" />
          <div className="tt-wrapped-loader-ring tt-wrapped-loader-ring--outer" />
          <div className="tt-wrapped-loader-ring tt-wrapped-loader-ring--mid" />
          <div className="tt-wrapped-loader-ring tt-wrapped-loader-ring--arc" />
          <div className="tt-wrapped-loader-ring tt-wrapped-loader-ring--inner" />
          <div className="tt-wrapped-loader-core">
            <svg className="tt-wrapped-loader-bolt" viewBox="224 208 576 608" fill="currentColor">
              <path d="M297.714 590.108 C257.738 590.108 235.231 544.152 259.741 512.570 L468.978 242.978 C483.016 224.891 511.998 234.818 511.998 257.714 L511.998 433.891 L726.279 433.891 C766.256 433.891 788.761 479.848 764.251 511.428 L555.015 781.022 C540.977 799.109 511.998 789.181 511.998 766.285 L511.998 590.108 L297.714 590.108 Z" />
            </svg>
          </div>
        </div>
        <p role="status" aria-live="polite" className="tt-wrapped-loader-label">
          {copy("wrapped.loading")}
        </p>
        <div className="tt-wrapped-loader-track" aria-hidden="true">
          <div className="tt-wrapped-loader-bar" />
        </div>
        <button type="button" onClick={back} className="tt-wrapped-loader-back">
          {copy("wrapped.back")}
        </button>
      </div>
    );
  }
  if (status === "error" || !data?.totals?.tokens) {
    const cloud = scope === "account";
    const currentYear = new Date().getFullYear();
    const otherYear = cloud
      ? selectedYear && (selectedYear === currentYear ? currentYear - 1 : currentYear)
      : data?.available_years?.find((year) => year !== data.year);
    const message = cloud
      ? status === "error" ? copy("wrapped.account_error") : copy("wrapped.account_empty")
      : status === "error" ? copy("wrapped.error", { error: error?.message })
        : copy("wrapped.empty", { command: "tracker sync" });
    return (
      <div className="flex min-h-screen items-center justify-center bg-oai-gray-950 px-6">
        <div className="max-w-md text-sm text-oai-gray-200">
          <p role="status">{message}</p>
          <div className="mt-5 flex flex-wrap gap-5">
            {status === "error" && (
              <button type="button" onClick={retry} className="cursor-pointer underline">
                {copy("cloud.action.retry")}
              </button>
            )}
            {otherYear && (
              <button type="button" onClick={() => setSelectedYear(otherYear)} className="cursor-pointer underline">
                {otherYear}
              </button>
            )}
            {cloud && source.localHost && (
              <button type="button" onClick={() => setLocalOnly(true)} className="cursor-pointer underline">
                {copy("wrapped.local_action")}
              </button>
            )}
            <button type="button" onClick={back} className="cursor-pointer underline">
              {copy("wrapped.back")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeYear = data.year;
  const years = Array.isArray(data.available_years) && data.available_years.length !== 0
    ? data.available_years
    : [activeYear];
  const hasMultipleYears = years.length !== 1;

  const iframeQs = new URLSearchParams({
    year: String(activeYear),
    tz: String(data.tz_offset_minutes ?? -new Date().getTimezoneOffset()),
    lang,
  });
  if (handle) iframeQs.set("handle", handle);
  const scene = startAtAward ? "#scene=6" : "";
  const iframeSrc = scope === "local"
    ? `/functions/tokentracker-wrapped-html?${iframeQs.toString()}${scene}`
    : undefined;

  // Populate the film's own header. Dashboard controls must not cover the
  // timeline and the file saved by the viewer must work without the dashboard.
  function installControls(event) {
    const doc = event.currentTarget.contentDocument;
    if (doc?.getElementById("btn-enter") || doc?.getElementById("award-png")) {
      if (tracked.current !== activeYear) {
        tracked.current = activeYear;
        wrappedEvent("ready");
      }
    }
    const linkButton = doc?.getElementById("btn-public-link");
    const signIn = doc?.getElementById("btn-sign-in-to-share");
    if (linkButton && supportsWrappedLinks()) {
      if (source.auth) {
        doc.defaultView.wrappedLinks = createWrappedLinks(source.auth, data, () => doc.documentElement.lang);
        linkButton.hidden = false;
        const quickLink = doc.getElementById("btn-quick-link");
        if (quickLink) quickLink.hidden = false;
      } else if (signIn && scope === "local") {
        signIn.hidden = false;
        signIn.onclick = () => {
          const next = new URLSearchParams({ year: String(activeYear), scope: "local", lang: doc.documentElement.lang });
          navigate("/login?next=" + encodeURIComponent("/wrapped?" + next));
        };
      }
    }
    const backButton = doc?.getElementById("app-back");
    const collection = doc?.getElementById("app-awards");
    if (backButton) {
      backButton.hidden = false;
      backButton.onclick = back;
    }
    if (collection) {
      collection.hidden = false;
      collection.onclick = () => navigate("/achievements");
    }
    if (!hasMultipleYears) return;
    const select = doc?.getElementById("years");
    if (!select) return;
    select.replaceChildren(...years.map((year) => new Option(String(year), String(year))));
    select.value = String(activeYear);
    select.hidden = false;
    select.onchange = () => setSelectedYear(Number(select.value));
  }

  return (
    <iframe
      ref={frame}
      key={activeYear}
      src={iframeSrc}
      srcDoc={html}
      title={`${copy("wrapped.kicker")} ${activeYear}`}
      className="w-full h-dvh border-0 block"
      allow="autoplay; clipboard-write"
      onLoad={installControls}
    />
  );
}
