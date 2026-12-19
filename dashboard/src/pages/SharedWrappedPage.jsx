import React, { useEffect, useRef, useState } from "react";
import { listenToFilm, wrappedEvent } from "../lib/wrapped-events";
import { copy } from "../lib/copy";
import { CLOUDFLARE_API_URL } from "../lib/insforge-deployment-config.mjs";
import { restoreWrappedSnapshot } from "../lib/wrapped-snapshot";
import { annualCatalog, renderWrappedHtml } from "virtual:wrapped-runtime";

export async function readSharedFilm(id, signal) {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const response = await fetch(CLOUDFLARE_API_URL + "/functions/tokentracker-wrapped-share?id=" + id, {
    credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("share_unavailable");
  const { snapshot } = await response.json();
  const { report, lang } = restoreWrappedSnapshot(snapshot, annualCatalog);
  return renderWrappedHtml(report, { lang });
}

function readHashId() {
  return window.location.hash.slice(1).trim().replace(/\/+$/, "");
}

export default function SharedWrappedPage() {
  const [id, setId] = useState(readHashId);
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const change = () => setId(readHashId());
    const restore = event => { if (event.persisted) setAttempt(n => n + 1); };
    window.addEventListener("hashchange", change);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    readSharedFilm(id, signal).then(html => {
      if (!signal.aborted) setResult({ id, attempt, html });
    }).catch(() => {
      if (!signal.aborted) setResult({ id, attempt, failed: true });
    });
    return () => controller.abort();
  }, [id, attempt]);
  const current = result?.id === id && result?.attempt === attempt ? result : null;
  const frame = useRef(null);
  useEffect(() => {
    if (!frame.current || !current?.html) return;
    wrappedEvent("visitor", "share");
    return listenToFilm(frame.current, true);
  }, [current]);
  if (current?.html) {
    return (
      <iframe
        ref={frame}
        className="block h-dvh w-full border-0"
        title={copy("wrapped.kicker")}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads"
        allow="autoplay; clipboard-write"
        srcDoc={current.html}
      />
    );
  }
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-5 bg-oai-gray-950 px-6 text-center text-white">
      <p className="text-lg">{copy("wrapped.kicker")}</p>
      <p role="status" className="text-sm text-oai-gray-300">
        {copy(!current ? "wrapped.loading" : current.failed ? "wrapped.shared_error" : "wrapped.shared_missing")}
      </p>
      {current?.failed && (
        <button type="button" className="cursor-pointer underline" onClick={() => setAttempt(n => n + 1)}>
          {copy("cloud.action.retry")}
        </button>
      )}
      {current && <a className="text-sm underline" href="/wrapped">{copy("wrapped.shared_start")}</a>}
    </main>
  );
}
