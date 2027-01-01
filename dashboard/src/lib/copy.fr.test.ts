import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copy, getCopyLocale, setCopyLocale } from "./copy";

describe("French copy coverage for newer dashboard features", () => {
  let previousLocale: string;
  beforeEach(() => {
    previousLocale = getCopyLocale();
    setCopyLocale("fr-FR");
  });
  afterEach(() => setCopyLocale(previousLocale));

  it("preserves the newly added upstream Reset Radar translation", () => {
    expect(copy("tools.nav.reset_radar")).toBe("Radar de reset");
  });

  it("localizes the usage profile selector", () => {
    expect(copy("dashboard.profile_filter.all")).toBe("Tous les profils");
    expect(copy("dashboard.profile_filter.default", { provider: "Claude" })).toBe("Claude (par défaut)");
  });

  it("interpolates update versions and server status in French", () => {
    expect(copy("nav.update_available", { version: "1.5.70" })).toBe("Mettre à jour vers la v1.5.70");
    expect(copy("settings.instance.test.ok", { status: 200 })).toBe("Serveur accessible (HTTP 200).");
    expect(copy("settings.instance.confirm.description")).toContain("Changer de serveur vous déconnecte");
  });

  it("localizes quota windows without changing login commands or credit placeholders", () => {
    expect(copy("limits.muse.setupHint.title")).toBe("Connecter Muse Code");
    expect(copy("limits.muse.setupHint.snippet_login")).toBe("muse login");
    expect(copy("limits.openkodo.setupHint.snippet_login")).toBe("ok auth login");
    expect(copy("limits.label.doubao_7d")).toBe("7j");
    expect(copy("limits.credits_usd.detail", { used: "5", limit: "20", remaining: "15" }))
      .toBe("5 $ / 20 $ utilisés · 15 $ restants");
  });
});
