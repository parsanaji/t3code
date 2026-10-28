import { describe, expect, it, vi } from "vite-plus/test";

import type { CompressImageFileResult } from "./lib/imageCompression";
import {
  CHAT_BACKGROUND_MAX_EDGE,
  type ChatBackgroundImage,
  type ChatBackgroundImageStorage,
  createChatBackgroundImageStore,
} from "./chatBackgroundImages.logic";

function createMemoryStorage(): ChatBackgroundImageStorage & {
  readonly records: Map<string, ChatBackgroundImage>;
} {
  const records = new Map<string, ChatBackgroundImage>();
  return {
    records,
    get: async (id) => records.get(id),
    put: async (image) => {
      records.set(image.id, image);
    },
    keys: async () => [...records.keys()],
    remove: async (id) => {
      records.delete(id);
    },
  };
}

function createStore(overrides: {
  storage?: ChatBackgroundImageStorage;
  prepare?: (file: File) => Promise<CompressImageFileResult>;
  measure?: (blob: Blob) => Promise<{ width: number; height: number }>;
  downscale?: (blob: Blob, size: { width: number; height: number }) => Promise<Blob>;
}) {
  let nextId = 0;
  const prepare = vi.fn(
    overrides.prepare ??
      (async (file: File): Promise<CompressImageFileResult> => ({
        ok: true,
        file,
        recompressed: false,
      })),
  );
  const measure = vi.fn(overrides.measure ?? (async () => ({ width: 2560, height: 1600 })));
  const downscale = vi.fn(
    overrides.downscale ??
      (async (): Promise<Blob> => {
        throw new Error("Not expected to downscale.");
      }),
  );
  const storage = overrides.storage ?? createMemoryStorage();
  const store = createChatBackgroundImageStore({
    storage,
    prepare,
    measure,
    downscale,
    createId: () => `bg-${++nextId}`,
    now: () => "2026-10-13T12:00:00.000Z",
  });
  return { store, storage, prepare, measure, downscale };
}

const image = (name = "dunes.jpg", type = "image/jpeg") =>
  new File([new Uint8Array([1, 2, 3])], name, { type });

describe("chat background images", () => {
  it("saves a picked image under a new id and loads it back", async () => {
    const { store } = createStore({});

    const saved = await store.save(image());

    expect(saved).toEqual({
      ok: true,
      image: {
        id: "bg-1",
        blob: expect.any(Blob),
        name: "dunes.jpg",
        width: 2560,
        height: 1600,
        savedAt: "2026-10-13T12:00:00.000Z",
      },
    });
    const loaded = await store.load("bg-1");
    expect(loaded).toEqual(saved.ok ? saved.image : null);
    expect(loaded?.blob).toBe(saved.ok ? saved.image.blob : null);
  });

  it("keeps an image within the size limits byte for byte", async () => {
    const picked = image();
    const { store, downscale } = createStore({
      measure: async () => ({ width: CHAT_BACKGROUND_MAX_EDGE, height: 2160 }),
    });

    const saved = await store.save(picked);

    expect(saved.ok && saved.image.blob).toBe(picked);
    expect(downscale).not.toHaveBeenCalled();
  });

  it.each([
    [
      { width: 6000, height: 8000 },
      { width: 2880, height: 3840 },
    ],
    [
      { width: 7680, height: 4320 },
      { width: CHAT_BACKGROUND_MAX_EDGE, height: 2160 },
    ],
    [
      { width: 40_000, height: 3 },
      { width: CHAT_BACKGROUND_MAX_EDGE, height: 1 },
    ],
  ])("downscales %o to fit a 4K screen, as %o", async (measured, fitted) => {
    const smaller = new Blob([new Uint8Array([4])], { type: "image/webp" });
    const { store, downscale, measure } = createStore({
      measure: async () => measured,
      downscale: async () => smaller,
    });

    const saved = await store.save(image("large.jpg"));

    expect(downscale).toHaveBeenCalledWith(expect.any(File), fitted);
    expect(measure).toHaveBeenCalledOnce();
    expect(saved).toMatchObject({ ok: true, image: fitted });
    expect(saved.ok && saved.image.blob).toBe(smaller);
  });

  it("reports an image too large to downscale without storing it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, storage } = createStore({
      measure: async () => ({ width: 20_000, height: 20_000 }),
      downscale: async () => {
        throw new Error("Canvas allocation failed.");
      },
    });

    expect(await store.save(image("huge.png", "image/png"))).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(await storage.keys()).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Could not shrink the chat background image.",
      expect.objectContaining({ message: "Canvas allocation failed." }),
    );
    warn.mockRestore();
  });

  it("stores what the shared image pipeline produced, not the original file", async () => {
    const shrunk = new File([new Uint8Array([9])], "huge.webp", { type: "image/webp" });
    const { store } = createStore({
      prepare: async () => ({ ok: true, file: shrunk, recompressed: true }),
    });

    const saved = await store.save(image("huge.png", "image/png"));

    expect(saved.ok && saved.image.blob).toBe(shrunk);
    expect(saved.ok && saved.image.name).toBe("huge.png");
  });

  it("accepts an image whose file has no type, by its extension", async () => {
    const { store, prepare } = createStore({});

    const saved = await store.save(image("wallpaper.png", ""));

    expect(saved.ok).toBe(true);
    expect(prepare.mock.calls[0]?.[0].type).toBe("image/png");
  });

  it("accepts HEIC photos so the pipeline can convert them", async () => {
    const { store, prepare } = createStore({});

    expect((await store.save(image("IMG_0001.HEIC", ""))).ok).toBe(true);
    expect(prepare).toHaveBeenCalledOnce();
  });

  it.each([
    ["notes.txt", "text/plain"],
    ["logo.svg", "image/svg+xml"],
  ])("rejects %s, which is not a raster image, without storing anything", async (name, type) => {
    const { store, storage, prepare } = createStore({});

    expect(await store.save(image(name, type))).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(await storage.keys()).toEqual([]);
  });

  it("reports a pipeline that throws as unreadable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, storage } = createStore({
      prepare: async () => {
        throw new Error("Decoder crashed.");
      },
    });

    expect(await store.save(image())).toEqual({ ok: false, reason: "unreadable" });
    expect(await storage.keys()).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Could not read the picked chat background image.",
      expect.objectContaining({ message: "Decoder crashed." }),
    );
    warn.mockRestore();
  });

  it.each(["too-large", "unreadable"] as const)(
    "reports a %s image from the pipeline without storing it",
    async (reason) => {
      const { store, storage } = createStore({ prepare: async () => ({ ok: false, reason }) });

      expect(await store.save(image())).toEqual({ ok: false, reason });
      expect(await storage.keys()).toEqual([]);
    },
  );

  it("reports an image that cannot be decoded as unreadable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, storage } = createStore({
      measure: async () => {
        throw new Error("The source image could not be decoded.");
      },
    });

    expect(await store.save(image("broken.jpg"))).toEqual({ ok: false, reason: "unreadable" });
    expect(await storage.keys()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("reports a storage failure, such as a full disk", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = createMemoryStorage();
    const { store } = createStore({
      storage: {
        ...storage,
        put: async () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
      },
    });

    expect(await store.save(image())).toEqual({ ok: false, reason: "storage" });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Could not store the chat background image.",
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
    warn.mockRestore();
  });

  it("loads nothing for an id it does not hold", async () => {
    const { store } = createStore({});

    expect(await store.load("bg-missing")).toBeNull();
  });

  it("loads nothing when storage fails or holds something that is not an image", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = createMemoryStorage();
    const failing = createStore({
      storage: {
        ...storage,
        get: async () => {
          throw new DOMException("Connection is closing.", "InvalidStateError");
        },
      },
    });
    const corrupt = createStore({
      storage: {
        ...storage,
        get: async () => ({ id: "bg-1", name: "x" }) as unknown as ChatBackgroundImage,
      },
    });

    expect(await failing.store.load("bg-1")).toBeNull();
    expect(await corrupt.store.load("bg-1")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("prunes every image except the one in use", async () => {
    const { store, storage } = createStore({});
    await store.save(image("one.jpg"));
    await store.save(image("two.jpg"));
    await store.save(image("three.jpg"));

    await store.prune("bg-2");

    expect(await storage.keys()).toEqual(["bg-2"]);
  });

  it("prunes every image when none is in use", async () => {
    const { store, storage } = createStore({});
    await store.save(image("one.jpg"));
    await store.save(image("two.jpg"));

    await store.prune(null);

    expect(await storage.keys()).toEqual([]);
  });

  it("keeps pruning past an image it cannot delete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const storage = createMemoryStorage();
    const { store } = createStore({
      storage: {
        ...storage,
        remove: async (id) => {
          if (id === "bg-1") throw new DOMException("Transaction aborted.", "AbortError");
          await storage.remove(id);
        },
      },
    });
    await store.save(image("one.jpg"));
    await store.save(image("two.jpg"));
    await store.save(image("three.jpg"));

    await expect(store.prune("bg-3")).resolves.toBeUndefined();

    expect(await storage.keys()).toEqual(["bg-1", "bg-3"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("removes only the image that is no longer in use", async () => {
    const { store, storage } = createStore({});
    await store.save(image("one.jpg"));
    await store.save(image("two.jpg"));

    await store.remove("bg-1");

    expect(await storage.keys()).toEqual(["bg-2"]);
  });

  it("does not fail when removing an image storage cannot delete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store } = createStore({
      storage: {
        ...createMemoryStorage(),
        remove: async () => {
          throw new DOMException("Transaction aborted.", "AbortError");
        },
      },
    });

    await expect(store.remove("bg-1")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
