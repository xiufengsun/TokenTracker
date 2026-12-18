import React, { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useReducedMotion } from "motion/react";
import { ArrowUpRight, Pause, Play } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { trackIPhoneClick } from "../../lib/analytics.js";
import { IPHONE_PREVIEW_URL, IPHONE_STORE_URL } from "../../lib/config";
import { copy, getCopyLocale } from "../../lib/copy";
import { detectOS } from "../../lib/os";
import { AppleIcon } from "../marketing/v3/icons.jsx";
import { IPhoneStage } from "./IPhoneStage.jsx";
import "./iphone-showcase.css";

function IPhoneDownload({ source }) {
  const showQR = detectOS() !== "iphone";
  const store = IPHONE_STORE_URL;
  const href = store || IPHONE_PREVIEW_URL;
  const scanLabel = store ? copy("iphone.scan_download") : copy("iphone.scan_preview");

  return (
    <div className="tt-iphone-download">
      {showQR && (
        <QRCodeSVG className="tt-iphone-qr" value={href} size={111} level="M"
          marginSize={4} role="img" aria-label={scanLabel} />
      )}
      <div>
        {store ? (
          <a className="tt-iphone-button" href={store} onClick={() => trackIPhoneClick(source, "app_store")}
            target={showQR ? "_blank" : undefined} rel="noopener noreferrer">
            <AppleIcon className="size-5 shrink-0" />
            {copy("iphone.download")}
          </a>
        ) : (
          <p className="tt-iphone-coming">{copy("iphone.coming")}</p>
        )}
        {showQR && <p className="tt-iphone-scan">{scanLabel}</p>}
        <p className="tt-iphone-requires">{copy("iphone.requires")}</p>
      </div>
    </div>
  );
}

export function IPhoneShowcase({ source, animate = true }) {
  const root = useRef(null);
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const [visible, setVisible] = useState(false);
  const reduced = useReducedMotion();
  const motionEnabled = animate && !reduced;
  const Heading = source === "page" ? "h1" : "h2";
  const features = [
    { scene: "usage", label: copy("iphone.usage"), caption: copy("iphone.usage_detail") },
    { scene: "quota", label: copy("iphone.limits"), caption: copy("iphone.limits_detail") },
    { scene: "widgets", label: copy("iphone.widgets"), caption: copy("iphone.widgets_detail") },
    { scene: "orbit", label: copy("iphone.share"), caption: copy("iphone.share_detail") },
  ];

  useEffect(() => {
    const element = root.current;
    if (source === "landing" && window.location.hash === "#app") element.scrollIntoView();
    if (!motionEnabled) return;
    let inView = true;
    const update = () => setVisible(inView && !document.hidden);
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(
      ([entry]) => {
        inView = entry.isIntersecting && entry.intersectionRatio >= 0.15;
        update();
      },
      { threshold: 0.15 },
    );
    if (observer) observer.observe(element);
    else update();
    document.addEventListener("visibilitychange", update);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [motionEnabled, source]);

  function move(step) {
    setActive((current) => (current + step + features.length) % features.length);
  }

  return (
    <section
      ref={root}
      id="app"
      lang={getCopyLocale()}
      className="tt-iphone"
      data-source={source}
      data-animate={motionEnabled}
      data-visible={visible}
      data-playing={motionEnabled && visible && !paused}
      aria-label={copy("landing.v2.install.os_iphone")}
    >
      <div className="tt-iphone-layout">
        <div className="tt-iphone-intro">
          <div className="tt-iphone-brand">
            <img src="/iphone-app/icon.webp" width="38" height="38" alt="" />
            {copy("landing.v2.install.os_iphone")}
          </div>
          <Heading className="tt-iphone-headline">
            {copy("iphone.title")}
            <span>{copy("iphone.subtitle")}</span>
          </Heading>
        </div>
        <div className="tt-iphone-art">
          <IPhoneStage scene={features[active].scene} animate={motionEnabled} onSwipe={move} />
        </div>
        <div className="tt-iphone-demo">
          <div role="group" className="tt-iphone-controls" aria-label={copy("iphone.demo")}>
            {features.map((feature, index) => (
              <button
                key={feature.scene}
                type="button"
                aria-pressed={active === index}
                onClick={() => setActive(index)}
              >
                {feature.label}
                {motionEnabled && active === index && (
                  <span className="tt-iphone-progress" aria-hidden="true" onAnimationEnd={() => move(1)} />
                )}
              </button>
            ))}
            {motionEnabled && (
              <button
                className="tt-iphone-play"
                type="button"
                onClick={() => setPaused((value) => !value)}
                aria-label={paused ? copy("iphone.play") : copy("iphone.pause")}
              >
                {paused ? <Play size={14} fill="currentColor" /> : <Pause size={14} fill="currentColor" />}
              </button>
            )}
          </div>
          <div className="tt-iphone-captions">
            {features.map((feature, index) => (
              <p key={feature.scene} aria-hidden={active !== index}>{feature.caption}</p>
            ))}
          </div>
        </div>
        <IPhoneDownload source={source} />
        <div className="tt-iphone-setup">
          <p>{copy("iphone.sync")}</p>
          {source === "dashboard" && (
            <Link to="/settings?section=cloud" onClick={() => trackIPhoneClick(source, "sync_settings")}>
              {copy("iphone.sync_settings")} <ArrowUpRight size={14} aria-hidden />
            </Link>
          )}
          {source === "landing" && (
            <a href="/app" onClick={() => trackIPhoneClick(source, "details")}>
              {copy("iphone.details")} <ArrowUpRight size={14} aria-hidden />
            </a>
          )}
        </div>
      </div>
    </section>
  );
}
