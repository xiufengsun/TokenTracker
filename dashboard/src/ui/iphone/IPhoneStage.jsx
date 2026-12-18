import React, { useId } from "react";
import { AnimatePresence, motion } from "motion/react";
import { getCopyLocale } from "../../lib/copy";
import "./iphone-stage.css";

// All rectangles are in the original 1206 x 2622 iPhone 18 Pro simulator captures.
// The magnified layers reuse those exact pixels, including localized charts.
const details = {
  usage: [["widgets", 60, 465, 1086, 506]],
  quota: [["quota", 57, 560, 1092, 512], ["quota", 57, 1125, 1092, 512]],
  widgets: [465, 1144, 1823].map((y) => ["widgets", 60, y, 1086, 506]),
  orbit: [["orbit", 62, 420, 1082, 1352]],
};

// Coordinates sampled from the native chart, identical in both languages.
// Once drawn, the overlay hands back to the original screenshot.
function UsageBars() {
  const bars = [[407, 1325], [441, 1180], [476, 1099], [510, 1208],
    [579, 1134], [614, 1036], [648, 1177], [683, 1294]];
  return (
    <svg className="tt-phone-bars" viewBox="0 0 1206 2622">
      <rect x="402" y="1030" width="312" height="390" />
      {bars.map(([x, y], i) => (
        <rect key={x} x={x} y={y} width="25" height={1418 - y} rx="11"
          style={{ animationDelay: `${430 + i * 85}ms` }} />
      ))}
    </svg>
  );
}

function TrendTrace() {
  return (
    <svg className="tt-phone-trace" viewBox="0 0 1086 506" fill="none">
      <path pathLength="100" stroke="currentColor" strokeWidth="8" strokeLinecap="round"
        d="M45 401C105 460 110 476 170 442S305 372 345 372S410 385 465 387C532 388 528 440 570 456S624 395 680 386S745 380 820 378S874 362 945 384C990 397 1012 367 1041 362" />
    </svg>
  );
}

function LightTrails() {
  const gradient = useId();
  return (
    <svg className="tt-phone-trails" viewBox="0 0 900 560" fill="none">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="0">
          <stop stopColor="currentColor" stopOpacity="0" />
          <stop offset=".22" stopColor="currentColor" />
          <stop offset=".46" stopColor="white" />
          <stop offset=".76" stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g stroke={`url(#${gradient})`}>
        {Array.from({ length: 19 }, (_, i) => {
          const t = i - 9;
          const path = `M 0 ${398 + t * 12} C 265 ${468 - t * 20}, 570 ${26 + t * 27}, 900 ${132 + t * 8}`;
          return (
            <path key={i} d={path} opacity={i === 9 ? 0.85 : 0.32 - Math.abs(t) * 0.025}
              strokeWidth={i === 9 ? 1.7 : 0.85} />
          );
        })}
      </g>
      <path className="tt-phone-signal" d="M0 398C265 468 570 26 900 132" pathLength="100"
        stroke="white" strokeLinecap="round" strokeWidth="2.5" strokeDasharray="1.4 98.6" />
    </svg>
  );
}

export function IPhoneStage({ scene = "usage", compact = false, animate = true, onSwipe }) {
  const language = getCopyLocale().startsWith("zh") ? "zh" : "en";
  const src = (name) => `/iphone-app/${name}-${language}.webp`;
  const touchStart = React.useRef(null);

  return (
    <div
      aria-hidden="true"
      className={compact ? "tt-phone-stage tt-phone-mini" : "tt-phone-stage"}
      data-scene={scene}
      onTouchStart={(event) => { touchStart.current = event.touches.length === 1 ? event.touches[0] : null; }}
      onTouchEnd={(event) => {
        const start = touchStart.current;
        touchStart.current = null;
        if (!start || !onSwipe) return;
        const dx = event.changedTouches[0].clientX - start.clientX;
        const dy = event.changedTouches[0].clientY - start.clientY;
        if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) {
          onSwipe(dx < 0 ? 1 : -1);
        }
      }}
    >
      <LightTrails />
      <div className="tt-phone-rig">
        <div className="tt-phone-body">
          <div className="tt-phone-screen"
            style={scene === "usage" ? undefined : { "--detail-screen": `url("${src(scene)}")` }}>
            {(compact ? ["usage"] : Object.keys(details)).map((name) => (
              <img key={name} alt="" loading="lazy" decoding="async" draggable="false"
                src={src(name)} width="804" height="1748" data-active={scene === name} />
            ))}
            {animate && scene === "usage" && <UsageBars />}
            <div className="tt-phone-camera" />
          </div>
        </div>
      </div>
      {!compact && (
        <AnimatePresence>
          <motion.div className="tt-phone-depth" key={scene} data-shot={scene}
            exit={animate ? { opacity: 0, scale: .87 } : undefined} transition={{ duration: .22 }}>
            {details[scene].map(([image, x, y, w, h], i) => (
              <div className="tt-phone-layer" key={y} data-layer={i}
                style={{ aspectRatio: `${w} / ${h}`, "--delay": `${scene === "usage" ? 950 : 330 + i * 190}ms` }}>
                <img src={src(image)} alt="" draggable="false" loading="lazy" decoding="async"
                  style={{ width: `${1206 / w * 100}%`, left: `${-x / w * 100}%`, top: `${-y / h * 100}%` }} />
                {animate && image === "widgets" && y === 465 && <TrendTrace />}
              </div>
            ))}
          </motion.div>
        </AnimatePresence>
      )}
    </div>
  );
}
