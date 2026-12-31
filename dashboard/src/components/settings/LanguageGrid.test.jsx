import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLanguageOptions } from "./AppearanceSection.jsx";
import { LanguageGrid } from "./LanguageGrid.jsx";
import { getCopyLocale, setCopyLocale } from "../../lib/copy";
import { SYSTEM_LOCALE, EN_LOCALE, JA_LOCALE, ZH_CN_LOCALE } from "../../lib/locale";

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

  it("shows the original flag artwork for all seven currently registered languages and the system monitor", () => {
    setCopyLocale(EN_LOCALE);
    const options = buildLanguageOptions();
    const { container } = render(<Stateful options={options} />);
    expect(options).toHaveLength(8);
    expect(container.querySelectorAll("img[data-language-flag]")).toHaveLength(7);
    for (const { value, label } of options) {
      const card = screen.getByRole("radio", { name: label }).closest("label");
      const flag = card.querySelector("img[data-language-flag]");
      if (value === SYSTEM_LOCALE) {
        expect(flag).toBeNull();
        expect(card.querySelector("svg.lucide-monitor")).toBeInTheDocument();
      } else {
        expect(flag).toHaveAttribute("data-language-flag", value);
        expect(flag).toHaveAttribute("alt", "");
        expect(flag).toHaveAttribute("aria-hidden", "true");
        expect(card.textContent).toBe(label);
      }
    }
    for (const unregistered of ["es", "pt-BR", "ru", "ar"]) {
      expect(container.querySelector(`input[value="${unregistered}"]`)).toBeNull();
      expect(container.querySelector(`img[data-language-flag="${unregistered}"]`)).toBeNull();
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

  it("restores keyboard focus when the locale change remounts the settings route", async () => {
    setCopyLocale(EN_LOCALE);
    const user = userEvent.setup();
    function RemountingRoute() {
      const [locale, setLocale] = React.useState(EN_LOCALE);
      return <LanguageGrid key={locale} locale={locale} setLocale={setLocale} options={buildLanguageOptions()} label="Language" hint="Language hint" />;
    }
    render(<RemountingRoute />);
    const english = screen.getByRole("radio", { name: "English" });
    english.focus();
    await user.keyboard("{ArrowRight}");
    const selected = screen.getByRole("radio", { name: buildLanguageOptions().find(o => o.value === ZH_CN_LOCALE).label });
    expect(selected).toBeChecked();
    expect(english).not.toBeInTheDocument();
    await waitFor(() => expect(selected).toHaveFocus());
  });

  it("never restores focus to a card after the user focuses another control", async () => {
    setCopyLocale(EN_LOCALE);
    const user = userEvent.setup();
    const elsewhereLabel = "Elsewhere";
    function RemountingRoute() {
      const [locale, setLocale] = React.useState(EN_LOCALE);
      const elsewhere = React.useRef(null);
      React.useLayoutEffect(() => {
        if (locale !== EN_LOCALE) elsewhere.current?.focus();
      }, [locale]);
      return <><button ref={elsewhere}>{elsewhereLabel}</button><LanguageGrid key={locale} locale={locale} setLocale={setLocale} options={buildLanguageOptions()} label="Language" hint="Language hint" /></>;
    }
    render(<RemountingRoute />);
    screen.getByRole("radio", { name: "English" }).focus();
    await user.keyboard("{ArrowRight}");
    const elsewhere = screen.getByRole("button", { name: elsewhereLabel });
    expect(elsewhere).toHaveFocus();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(elsewhere).toHaveFocus();
  });

  it("automatically adds newly registered locale artwork and keeps groups independent", () => {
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
    expect(ar[0].closest("label").querySelector("img[data-language-flag]")).toHaveAttribute("data-language-flag", "ar");
  });
});
