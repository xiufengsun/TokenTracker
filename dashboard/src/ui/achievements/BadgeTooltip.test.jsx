import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { copy } from "../../lib/copy";
import { BadgeMini } from "./BadgeMini";
import { BadgeStrip } from "./BadgeStrip";

const streak = { id: "streak", tier: 3 };
const locked = { id: "podium", tier: 0 };

describe("Leaderboard badge tooltips", () => {
  it("shows earned badge details on hover without intercepting row clicks", async () => {
    const user = userEvent.setup();
    const openProfile = vi.fn();
    render(
      <div onClick={openProfile}>
        <BadgeMini badges={[locked, streak]} />
      </div>,
    );
    const coin = screen.getByRole("img");
    expect(coin).not.toHaveAttribute("title");
    await user.hover(coin);
    const tip = within(await screen.findByRole("tooltip"));
    expect(tip.getByText(copy("achievements.badge.streak.name"))).toBeVisible();
    expect(tip.getByText(copy("achievements.tier.gold"))).toBeVisible();
    expect(tip.getByText(copy("achievements.badge.streak.desc"))).toBeVisible();
    await user.click(coin);
    expect(openProfile).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard focus and Escape on a mini badge", async () => {
    const user = userEvent.setup();
    render(<BadgeMini badges={[streak]} />);
    await user.tab();
    expect(await screen.findByRole("tooltip")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(screen.getByRole("img")).toHaveFocus();
  });

  it("labels locked profile badges and keeps the existing detail action", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<BadgeStrip badges={[locked]} isOwn onSelect={onSelect} />);
    const coin = screen.getByRole("button");
    expect(coin).not.toHaveAttribute("title");
    await user.tab();
    const tip = within(await screen.findByRole("tooltip"));
    expect(tip.getByText(copy("achievements.modal.locked"))).toBeVisible();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(locked);
  });
});
