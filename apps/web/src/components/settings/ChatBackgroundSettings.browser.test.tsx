import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { ChooseChatBackgroundResult } from "../../chatBackgroundChoice.logic";
import type { ChatBackgroundImageState } from "../../chatBackgroundImageUrl.logic";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let settings = null as unknown as UnifiedSettings;
  return {
    settings: {
      get: () => settings,
      set: (next: UnifiedSettings) => {
        settings = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    image: { status: "none" } as ChatBackgroundImageState,
    update: vi.fn(),
    choose: vi.fn<(file: File) => Promise<ChooseChatBackgroundResult>>(),
    clear: vi.fn<() => Promise<boolean>>(),
  };
});

vi.mock(import("../../chatBackgroundChoice"), () => ({
  chatBackgroundChoice: { choose: state.choose, clear: state.clear } as never,
}));
vi.mock(import("../../hooks/useChatBackgroundImage"), () => ({
  useChatBackgroundImage: () => state.image,
}));
vi.mock(import("./useScopedSettings"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  function useStoredSettings() {
    return useSyncExternalStore(state.settings.subscribe, state.settings.get);
  }
  return {
    ...(await original()),
    useScopedSettings: useStoredSettings as never,
    useUpdateScopedSettings: () => state.update,
  };
});

import { ChatBackgroundSettingsSection } from "./ChatBackgroundSettings";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

function setup(input: { imageId?: string; image?: ChatBackgroundImageState } = {}) {
  state.update.mockReset();
  state.choose.mockReset();
  state.clear.mockReset();
  state.settings.set({ ...DEFAULT_UNIFIED_SETTINGS, chatBackgroundImageId: input.imageId ?? null });
  state.image = input.image ?? { status: "none" };
}

function dragEvent(type: string, relatedTarget: EventTarget | null = null) {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["x"], "Sonoma.jpg", { type: "image/jpeg" }));
  return new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, relatedTarget });
}

async function renderSection() {
  const screen = await render(
    <>
      <ChatBackgroundSettingsSection />
      <input aria-label="Elsewhere" />
    </>,
  );
  const { container } = screen;
  return Object.assign(screen, {
    chooseButton: () =>
      [...container.querySelectorAll("button")].find((button) =>
        /^(Choose image…|Replace…|Saving…)$/.test(button.textContent ?? ""),
      )!,
    removeButton: () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Remove chat background"]'),
    preview: () => container.querySelector<HTMLElement>("[data-chat-background-preview]")!,
    alertText: () => container.querySelector('[role="alert"]')?.textContent ?? null,
    elsewhere: () => container.querySelector<HTMLInputElement>('[aria-label="Elsewhere"]')!,
    async pick(file: File) {
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const files = new DataTransfer();
      files.items.add(file);
      input.files = files.files;
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
  });
}

describe("chat background settings", () => {
  it("offers to choose an image, and nothing else, when none is set", async () => {
    setup();
    await using screen = await renderSection();

    expect(screen.chooseButton().textContent).toBe("Choose image…");
    expect(screen.removeButton()).toBeNull();
    expect(screen.container.querySelectorAll('input[type="range"]')).toHaveLength(0);
    expect(screen.preview().className).toContain("border-dashed");
  });

  it("disables the buttons while saving and explains a file it could not use", async () => {
    setup();
    const saving = deferred<ChooseChatBackgroundResult>();
    state.choose.mockReturnValue(saving.promise);
    await using screen = await renderSection();

    await screen.pick(new File(["x"], "notes.txt", { type: "text/plain" }));

    expect(screen.chooseButton().textContent).toBe("Saving…");
    expect(screen.chooseButton().disabled).toBe(true);

    await act(async () => saving.resolve({ ok: false, reason: "unsupported" }));

    await vi.waitFor(() =>
      expect(screen.alertText()).toBe(
        "'notes.txt' is not an image that can be used as a background.",
      ),
    );
    expect(screen.chooseButton().disabled).toBe(false);
  });

  it("recovers when a change fails unexpectedly", async () => {
    setup();
    state.choose.mockRejectedValue(new Error("unexpected"));
    await using screen = await renderSection();
    using consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await screen.pick(new File(["x"], "Sonoma.jpg", { type: "image/jpeg" }));

    await vi.waitFor(() =>
      expect(screen.alertText()).toBe("The background could not be saved. Try again."),
    );
    expect(screen.chooseButton().disabled).toBe(false);
    expect(consoleError).toHaveBeenCalledWith(
      "Could not change the chat background.",
      expect.objectContaining({ message: "unexpected" }),
    );
  });

  it("shows strength and blur once an image is chosen", async () => {
    setup({ imageId: "chat-background-1", image: { status: "ready", url: "blob:sonoma" } });
    await using screen = await renderSection();

    expect(screen.chooseButton().textContent).toBe("Replace…");
    expect(screen.removeButton()).not.toBeNull();
    expect(
      [...screen.container.querySelectorAll('input[type="range"]')].map((input) =>
        input.getAttribute("aria-label"),
      ),
    ).toEqual(["Background opacity", "Background blur"]);
  });

  it("moves keyboard focus to Choose once the remove button is gone", async () => {
    setup({ imageId: "chat-background-1", image: { status: "ready", url: "blob:sonoma" } });
    state.clear.mockImplementation(async () => {
      state.settings.set({ ...state.settings.get(), chatBackgroundImageId: null });
      return true;
    });
    await using screen = await renderSection();

    screen.removeButton()!.focus();
    await act(async () => screen.removeButton()!.click());

    await vi.waitFor(() => expect(document.activeElement).toBe(screen.chooseButton()));
    expect(screen.removeButton()).toBeNull();
    expect(screen.chooseButton().textContent).toBe("Choose image…");
  });

  it("keeps the image and says so when it could not be removed", async () => {
    setup({ imageId: "chat-background-1", image: { status: "ready", url: "blob:sonoma" } });
    state.clear.mockResolvedValue(false);
    await using screen = await renderSection();

    await act(async () => screen.removeButton()!.click());

    await vi.waitFor(() =>
      expect(screen.alertText()).toBe("The background could not be removed. Try again."),
    );
    expect(screen.removeButton()?.disabled).toBe(false);
  });

  it("does not take focus back after the user moved it elsewhere", async () => {
    setup();
    const saving = deferred<ChooseChatBackgroundResult>();
    state.choose.mockReturnValue(saving.promise);
    await using screen = await renderSection();

    screen.chooseButton().focus();
    await screen.pick(new File(["x"], "Sonoma.jpg", { type: "image/jpeg" }));
    screen.elsewhere().focus();
    await act(async () => saving.resolve({ ok: true }));

    await vi.waitFor(() => expect(screen.chooseButton().disabled).toBe(false));
    expect(document.activeElement).toBe(screen.elsewhere());
  });

  it("keeps the replaced image in the preview until the new one has loaded", async () => {
    setup({
      imageId: "chat-background-2",
      image: { status: "loading", previousUrl: "blob:previous" },
    });
    await using screen = await renderSection();

    expect(screen.preview().className).not.toContain("border-dashed");
    expect(screen.preview().innerHTML).toContain("blob:previous");
  });

  it("says when this device cannot load the chosen image", async () => {
    setup({ imageId: "chat-background-1", image: { status: "missing" } });
    await using screen = await renderSection();

    expect(screen.container.textContent).toContain(
      "This image could not be loaded on this device. Choose one to show it here.",
    );
    expect(screen.preview().className).toContain("border-dashed");
  });

  it("keeps the drop highlight while a file moves over the preview's own parts", async () => {
    setup({ imageId: "chat-background-1", image: { status: "ready", url: "blob:sonoma" } });
    await using screen = await renderSection();
    const inner = screen.preview().querySelector("span")!;

    await act(async () => screen.preview().dispatchEvent(dragEvent("dragover")));
    expect(screen.preview().className).toContain("ring-2");

    await act(async () => screen.preview().dispatchEvent(dragEvent("dragleave", inner)));
    expect(screen.preview().className).toContain("ring-2");

    await act(async () => screen.preview().dispatchEvent(dragEvent("dragleave", document.body)));
    expect(screen.preview().className).not.toContain("ring-2");
  });
});
