import { expect, it } from "vitest";
import { nativeReturnPage } from "../src/auth-native-return";
import core from "../../../dashboard/src/content/i18n/es/core.json";
import dashboard from "../../../dashboard/src/content/i18n/es/dashboard.json";

it("renders the native OAuth return page in Spanish", async () => {
  const destination = new URL("tokentracker://oauth/callback?code=synthetic");
  const request = new Request("https://example.test/callback", { headers: { "Accept-Language": "es-MX" } });
  const page = nativeReturnPage(destination, request, new Headers());
  expect(page.status).toBe(200);
  expect(page.headers.get("Content-Language")).toBe("es");
  const text = await page.text();
  expect(text).toContain(core["auth.callback.success"]);
  expect(text).toContain(core["auth.callback.redirecting"]);
  expect(text).toContain(dashboard["cloud.action.open_app"]);
  expect(text).toContain(destination.href);
});
