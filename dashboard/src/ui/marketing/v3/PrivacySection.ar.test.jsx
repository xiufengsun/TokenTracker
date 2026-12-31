import React from "react";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import marketing from "../../../content/i18n/ar/marketing.json";

vi.mock("./gsap.js", () => ({ gsap: { context: vi.fn() } }));
import { PrivacySection } from "./PrivacySection.jsx";

it("keeps the logical Arabic heading text in one auto-direction paragraph", () => {
  const title = marketing["landing.v3.privacy.title"];
  const { container } = render(<PrivacySection copy={(key) => marketing[key] || key} animate={false} />);
  const heading = screen.getByRole("heading", { level: 2 });
  expect(heading).toHaveAttribute("dir", "auto");
  expect(heading.textContent).toBe(title);
  expect(container.querySelector("section")).not.toHaveAttribute("dir");
  expect(heading.querySelectorAll(".lv3-privacy-word").length).toBeGreaterThan(1);
});
