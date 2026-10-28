import { describe, expect, it, vi } from "vite-plus/test";

import {
  createChatBackgroundChoice,
  describeChatBackgroundFailure,
} from "./chatBackgroundChoice.logic";
import type {
  ChatBackgroundImage,
  SaveChatBackgroundImageResult,
} from "./chatBackgroundImages.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const file = (name = "Sonoma.jpg") => new File([new Uint8Array([1])], name, { type: "image/jpeg" });

const storedImage = (id: string): ChatBackgroundImage => ({
  id,
  blob: new Blob([new Uint8Array([1])], { type: "image/webp" }),
  name: "Sonoma.jpg",
  width: 3840,
  height: 2160,
  savedAt: "2026-10-14T12:00:00.000Z",
});

function createChoice(
  overrides: {
    save?: (file: File) => Promise<SaveChatBackgroundImageResult>;
    setImageId?: (id: string | null) => Promise<void>;
    exclusive?: <A>(change: () => Promise<A>) => Promise<A>;
  } = {},
) {
  const events: string[] = [];
  let nextId = 0;
  const save = vi.fn(
    overrides.save ??
      (async () => {
        const image = storedImage(`bg-${++nextId}`);
        events.push(`save ${image.id}`);
        return { ok: true as const, image };
      }),
  );
  const setImageId = vi.fn(
    overrides.setImageId ??
      (async (id: string | null) => {
        events.push(`set ${id}`);
      }),
  );
  const prune = vi.fn(async (keepId: string | null) => {
    events.push(keepId === null ? "prune all" : `prune all but ${keepId}`);
  });
  const remove = vi.fn(async (id: string) => {
    events.push(`remove ${id}`);
  });
  const choice = createChatBackgroundChoice({
    save,
    setImageId,
    prune,
    remove,
    exclusive: overrides.exclusive ?? ((change) => change()),
  });
  return { choice, events, save, setImageId, prune, remove };
}

describe("choosing a chat background", () => {
  it("saves the image, then names it in settings, then drops the others", async () => {
    const { choice, events } = createChoice();

    await expect(choice.choose(file())).resolves.toEqual({ ok: true });

    expect(events).toEqual(["save bg-1", "set bg-1", "prune all but bg-1"]);
  });

  it("leaves settings alone when the image cannot be kept", async () => {
    const { choice, setImageId, prune } = createChoice({
      save: async () => ({ ok: false, reason: "too-large" }),
    });

    await expect(choice.choose(file())).resolves.toEqual({ ok: false, reason: "too-large" });

    expect(setImageId).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
  });

  it("deletes the new image and keeps the old ones when settings cannot be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { choice, remove, prune } = createChoice({
      setImageId: async () => {
        throw new Error("disk full");
      },
    });

    await expect(choice.choose(file())).resolves.toEqual({ ok: false, reason: "not-saved" });

    expect(remove).toHaveBeenCalledExactlyOnceWith("bg-1");
    expect(prune).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("clearing the chat background", () => {
  it("names no image in settings, then deletes every stored image", async () => {
    const { choice, events } = createChoice();

    await expect(choice.clear()).resolves.toBe(true);

    expect(events).toEqual(["set null", "prune all"]);
  });

  it("keeps the image when settings cannot be saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { choice, prune } = createChoice({
      setImageId: async () => {
        throw new Error("disk full");
      },
    });

    await expect(choice.clear()).resolves.toBe(false);

    expect(prune).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("overlapping changes", () => {
  it("finishes one change before starting the next, so a prune never deletes a newer image", async () => {
    const firstSave = deferred<SaveChatBackgroundImageResult>();
    let saves = 0;
    const { choice, events } = createChoice({
      save: async () => {
        saves += 1;
        if (saves === 1) return firstSave.promise;
        events.push("save bg-2");
        return { ok: true, image: storedImage("bg-2") };
      },
    });

    const first = choice.choose(file("first.jpg"));
    const second = choice.choose(file("second.jpg"));
    const cleared = choice.clear();
    await Promise.resolve();
    expect(events).toEqual([]);

    events.push("save bg-1");
    firstSave.resolve({ ok: true, image: storedImage("bg-1") });
    await Promise.all([first, second, cleared]);

    expect(events).toEqual([
      "save bg-1",
      "set bg-1",
      "prune all but bg-1",
      "save bg-2",
      "set bg-2",
      "prune all but bg-2",
      "set null",
      "prune all",
    ]);
  });

  it("holds the cross-window lock for each whole change", async () => {
    const { choice, events } = createChoice({
      exclusive: async (change) => {
        events.push("lock");
        try {
          return await change();
        } finally {
          events.push("unlock");
        }
      },
    });

    await Promise.all([choice.choose(file()), choice.clear()]);

    expect(events).toEqual([
      "lock",
      "save bg-1",
      "set bg-1",
      "prune all but bg-1",
      "unlock",
      "lock",
      "set null",
      "prune all",
      "unlock",
    ]);
  });

  it("keeps going after a change fails unexpectedly", async () => {
    const firstSave = deferred<SaveChatBackgroundImageResult>();
    let saves = 0;
    const { choice } = createChoice({
      save: async () => {
        saves += 1;
        if (saves === 1) return firstSave.promise;
        return { ok: true, image: storedImage("bg-2") };
      },
    });

    const first = choice.choose(file());
    const second = choice.choose(file());
    firstSave.reject(new Error("unexpected"));

    await expect(first).rejects.toThrow("unexpected");
    await expect(second).resolves.toEqual({ ok: true });
  });

  it("keeps going after a clear cannot save settings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let writes = 0;
    const { choice } = createChoice({
      setImageId: async () => {
        writes += 1;
        if (writes === 1) throw new Error("disk full");
      },
    });

    const cleared = choice.clear();
    const chosen = choice.choose(file());

    await expect(cleared).resolves.toBe(false);
    await expect(chosen).resolves.toEqual({ ok: true });
    warn.mockRestore();
  });
});

describe("describing a failed choice", () => {
  it.each([
    ["unsupported", "'notes.pdf' is not an image that can be used as a background."],
    ["too-large", "'notes.pdf' is too large to use, even after compression."],
    ["unreadable", "'notes.pdf' could not be read as an image."],
    ["storage", "'notes.pdf' could not be stored on this device."],
    ["not-saved", "The background could not be saved. Try again."],
  ] as const)("explains %s", (reason, message) => {
    expect(describeChatBackgroundFailure(reason, "notes.pdf")).toBe(message);
  });
});
