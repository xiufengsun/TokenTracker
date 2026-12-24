import { fireEvent, screen } from "@testing-library/react";

// Drive the shared calendar the way a person does: open the field, jump to the
// month, press the day. Assumes the English copy.
export function goToMonth(year, month) {
  fireEvent.click(screen.getAllByTitle("Choose month").at(-1));
  while (!screen.queryByText(String(year), { selector: ".tt-cal span" })) {
    fireEvent.click(screen.getByRole("button", { name: "Previous year" }));
  }
  const name = new Date(year, month - 1, 1).toLocaleString("en-US", { month: "short" });
  fireEvent.click(screen.getByRole("button", { name }));
}

export function pressDay(key) {
  const [year, month] = key.split("-").map(Number);
  const cell = () => document.querySelector(`.tt-cal [data-day="${key}"] button`);
  if (!cell()) goToMonth(year, month);
  fireEvent.click(cell());
}

export async function pickTime(label, value) {
  // Plain selectors: role queries walk every day cell and take seconds under load.
  fireEvent.click(screen.getByLabelText(label, { selector: "[role=combobox]" }));
  const list = await screen.findByLabelText(label, { selector: "[role=listbox]" });
  const option = [...list.querySelectorAll("[role=option]")].find((node) => node.textContent === value);
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.click(option);
}
