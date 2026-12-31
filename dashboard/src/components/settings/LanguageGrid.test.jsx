import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLanguageOptions } from "./AppearanceSection.jsx";
import { LanguageGrid } from "./LanguageGrid.jsx";
import { getCopyLocale, setCopyLocale } from "../../lib/copy";
import { SYSTEM_LOCALE, EN_LOCALE, JA_LOCALE, ZH_CN_LOCALE, ZH_TW_LOCALE } from "../../lib/locale";

const originalLocale = getCopyLocale();
afterEach(() => { cleanup(); setCopyLocale(originalLocale); });
function Stateful({ initial = SYSTEM_LOCALE, onChange = () => {}, options = buildLanguageOptions() }) {
  const [locale, setLocale] = React.useState(initial);
  return (
    <LanguageGrid locale={locale} setLocale={value => { setLocale(value); onChange(value); }} options={options} label="Language" hint="Language hint" />
  );
}

describe("expanded language cards", () => {
  it("uses the existing options and labels in one accessible radio group", () => {
    setCopyLocale(EN_LOCALE);
    const options = buildLanguageOptions();
    render(<Stateful options={options} />);
    const group = screen.getByRole("group", { name: "Language" });
    expect(group).toHaveAccessibleDescription("Language hint");
    expect(screen.getAllByRole("radio")).toHaveLength(options.length);
    for (const { value, label } of options) {
      const radio = screen.getByRole("radio", { name: label });
      expect(radio).toHaveAttribute("value", value);
      if (value === SYSTEM_LOCALE) expect(radio).toBeChecked();
      else {
        expect(radio).not.toBeChecked();
        expect(screen.getByText(label, { exact: true })).toHaveAttribute("lang", value);
        expect(screen.getByText(label, { exact: true })).toHaveAttribute("dir", "auto");
      }
    }
  });

  it("uses explicit regional flags only, name-only generic cards, and the system monitor", () => {
    setCopyLocale(EN_LOCALE);
    const { container } = render(<Stateful />);
    expect(container.querySelectorAll("img[data-language-flag]")).toHaveLength(2);
    for (const { value, label } of buildLanguageOptions()) {
      const card = screen.getByRole("radio", { name: label }).closest("label");
      const flag = card.querySelector("img[data-language-flag]");
      if ([ZH_CN_LOCALE, ZH_TW_LOCALE].includes(value)) {
        expect(flag).toHaveAttribute("data-language-flag", value);
        expect(flag).toHaveAttribute("alt", "");
        expect(flag).toHaveAttribute("aria-hidden", "true");
      } else {
        expect(flag).toBeNull();
        if (value === SYSTEM_LOCALE) expect(card.querySelector("svg.lucide-monitor")).toBeInTheDocument();
        else {
          expect(card.querySelector("img, svg:not(.lucide-check)")).toBeNull();
          expect(card.textContent).toBe(label);
        }
      }
    }
  });

  it("keeps native keyboard arrow navigation, selection and pointer behavior", async () => {
    setCopyLocale(EN_LOCALE);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Stateful initial={EN_LOCALE} onChange={onChange} />);
    const nameFor = value => buildLanguageOptions().find(o => o.value === value).label;
    await user.tab();
    expect(screen.getByRole("radio", { name: nameFor(EN_LOCALE) })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: nameFor(ZH_CN_LOCALE) })).toHaveFocus();
    expect(screen.getByRole("radio", { name: nameFor(ZH_CN_LOCALE) })).toBeChecked();
    expect(onChange).toHaveBeenCalledWith(ZH_CN_LOCALE);
    await user.click(screen.getByText(nameFor(JA_LOCALE), { exact: true }));
    expect(onChange).toHaveBeenLastCalledWith(JA_LOCALE);
    expect(screen.getAllByRole("radio").filter(radio => radio.checked)).toHaveLength(1);
  });

  it("automatically adds new locale options as name-only cards and keeps groups independent", () => {
    setCopyLocale(EN_LOCALE);
    const options = [...buildLanguageOptions(), { value: "ar", label: "العربية" }];
    render(<><Stateful options={options} /><Stateful initial="ar" options={options} /></>);
    const groups = screen.getAllByRole("group");
    let names = groups.map(group => new Set([...group.querySelectorAll("input")].map(input => input.name)));
    expect(names.every(group => group.size === 1)).toBe(true);
    expect([...names[0]][0]).not.toBe([...names[1]][0]);
    const ar = screen.getAllByRole("radio", { name: "العربية" });
    expect(ar).toHaveLength(2);
    expect(ar[1]).toBeChecked();
    expect(ar[0].closest("label").querySelector("img, svg:not(.lucide-check)")).toBeNull();
  });
});
