import { useEffect, useState } from "react";
import { DISPLAY_TIMEZONE_KEY, DISPLAY_TIMEZONE_CHANGED, getDisplayTimeZonePreference, getBrowserTimeZone, getBrowserTimeZoneOffsetMinutes } from "../lib/timezone";

function read() {
  return {
    preference: getDisplayTimeZonePreference(),
    timeZone: getBrowserTimeZone(),
    tzOffsetMinutes: getBrowserTimeZoneOffsetMinutes(),
  };
}

export function useDisplayTimeZone() {
  const [value, setValue] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const change = () => {
      const next = read();
      setValue(prev => prev.preference === next.preference && prev.timeZone === next.timeZone && prev.tzOffsetMinutes === next.tzOffsetMinutes ? prev : next);
    };
    const storage = event => {
      if (event.key == null || event.key === DISPLAY_TIMEZONE_KEY) change();
    };
    window.addEventListener(DISPLAY_TIMEZONE_CHANGED, change);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", change);
    change();
    return () => {
      window.removeEventListener(DISPLAY_TIMEZONE_CHANGED, change);
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", change);
    };
  }, []);
  return value;
}
