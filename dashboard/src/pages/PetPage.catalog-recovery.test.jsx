import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "../lib/copy";
import { PetPage } from "./PetPage.jsx";

const fixtures = vi.hoisted(() => {
  const builtins = [{ id: "clawd", displayName: "Clawd", nameKey: "pet.character.clawd" }];
  const avatar = { id: "avatar-fixture", displayName: "Fixture avatar", custom: true, spriteVersionNumber: 2 };
  return { builtins, avatar, listPets: vi.fn(), importAvatarImage: vi.fn() };
});
vi.mock("../lib/pets-api.js", () => ({
  BUILTIN_PETS: fixtures.builtins,
  listPets: fixtures.listPets,
  importAvatarImage: fixtures.importAvatarImage,
  installPetFromUrl: vi.fn(),
  importPetPackage: vi.fn(),
  importCodexPets: vi.fn(),
  listCodexImportable: vi.fn(async () => ({ importable: [] })),
  removePet: vi.fn(),
}));
vi.mock("../lib/pet-avatar.js", () => ({ isLocalAvatarOrigin: () => true }));
vi.mock("../ui/foundation/ClawdAnimated.jsx", () => ({
  ClawdAnimated: ({ character }) => <div data-character={character} />,
}));
vi.mock("../ui/foundation/FadeIn.jsx", () => ({ FadeIn: ({ children }) => <>{children}</> }));

function bridge() {
  const messages = [];
  window.history.pushState({}, "", "/pet-settings?app=1");
  window.webkit = { messageHandlers: { nativeBridge: { postMessage: message => messages.push(message) } } };
  return messages;
}
function nativeChoice(character) {
  window.dispatchEvent(new CustomEvent("native:petSettings", { detail: { visible: true, character, size: "medium" } }));
}
function selections(messages) {
  return messages.filter(message => message.type === "setPetSetting" && message.key === "character")
    .map(message => message.value);
}
beforeEach(() => {
  fixtures.listPets.mockReset();
  fixtures.importAvatarImage.mockReset();
});
afterEach(() => {
  window.history.pushState({}, "", "/");
  window.localStorage.removeItem("tokentracker_native_app");
  delete window.webkit;
});

describe("PetPage catalog recovery", () => {
  it("never persists Clawd while the native private choice is missing from the HTTP catalog", async () => {
    const messages = bridge();
    fixtures.listPets.mockRejectedValueOnce(new Error("temporary catalog failure"))
      .mockResolvedValueOnce(fixtures.builtins)
      .mockResolvedValue([...fixtures.builtins, fixtures.avatar]);
    render(<PetPage />);
    await act(async () => nativeChoice(fixtures.avatar.id));
    await waitFor(() => expect(fixtures.listPets).toHaveBeenCalledTimes(1));
    expect(selections(messages)).toEqual([]);
    // The first successful response may still omit the native-only legacy avatar.
    await act(async () => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(fixtures.listPets).toHaveBeenCalledTimes(2));
    expect(selections(messages)).toEqual([]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("button", { name: /^Fixture avatar/ })).toHaveAttribute("aria-pressed", "true");
    expect(selections(messages)).toEqual([]);
    // An explicit click still persists the user's replacement.
    await userEvent.setup().click(screen.getByRole("button", { name: copy("pet.character.clawd") }));
    expect(selections(messages)).toEqual(["clawd"]);
  });

  it("keeps the imported avatar selected after refresh fails and restores its card on retry", async () => {
    const messages = bridge();
    fixtures.listPets.mockResolvedValueOnce(fixtures.builtins)
      .mockRejectedValueOnce(new Error("temporary catalog failure"))
      .mockResolvedValue([...fixtures.builtins, fixtures.avatar]);
    fixtures.importAvatarImage.mockResolvedValue({ ok: true, pet: fixtures.avatar });
    render(<PetPage />);
    const input = await screen.findByLabelText(copy("pet.import.avatar"));
    await userEvent.setup().upload(input, new File(["fixture"], "avatar.png", { type: "image/png" }));
    await waitFor(() => expect(fixtures.listPets).toHaveBeenCalledTimes(2));
    expect(selections(messages)).toEqual([fixtures.avatar.id]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("button", { name: /^Fixture avatar/ })).toHaveAttribute("aria-pressed", "true");
    expect(selections(messages)).toEqual([fixtures.avatar.id]);
  });
});
