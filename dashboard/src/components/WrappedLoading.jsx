import React, { useEffect, useRef } from "react";
import { copy } from "../lib/copy";
import { mountWrappedLoadingCanvas } from "../lib/wrapped-loading-canvas";
import "../pages/wrapped-loading.css";

export function WrappedLoading({ onBack }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    return mountWrappedLoadingCanvas(canvasRef.current);
  }, []);

  return (
    <div className="tt-wrapped-loading">
      <div className="tt-wrapped-loader-ambient" aria-hidden="true" />
      <div className="tt-wrapped-loader-stage" aria-hidden="true">
        <canvas ref={canvasRef} className="tt-wrapped-loader-canvas" />
      </div>
      <p role="status" aria-live="polite" className="tt-wrapped-loader-label">
        {copy("wrapped.loading")}
      </p>
      <button type="button" onClick={onBack} className="tt-wrapped-loader-back">
        {copy("wrapped.back")}
      </button>
    </div>
  );
}
