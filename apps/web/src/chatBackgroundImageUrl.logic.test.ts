import { describe, expect, it, vi } from "vite-plus/test";

import {
  createChatBackgroundImageUrlSource,
  readChatBackgroundImageState,
} from "./chatBackgroundImageUrl.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

const image = () => ({ blob: new Blob([new Uint8Array([1])], { type: "image/webp" }) });

function createSource(
  overrides: {
    load?: (id: string) => Promise<{ blob: Blob } | null>;
    preload?: (url: string) => Promise<void>;
  } = {},
) {
  let nextUrl = 0;
  const load = vi.fn(overrides.load ?? (async () => image()));
  const preload = vi.fn(overrides.preload ?? (async () => {}));
  const createObjectUrl = vi.fn(() => `blob:${++nextUrl}`);
  const revokeObjectUrl = vi.fn();
  const source = createChatBackgroundImageUrlSource({
    load,
    preload,
    createObjectUrl,
    revokeObjectUrl,
  });
  return { source, load, preload, createObjectUrl, revokeObjectUrl };
}

describe("chat background image URL", () => {
  it("shows nothing until an image is chosen", () => {
    const { source } = createSource();

    expect(source.getSnapshot()).toEqual({ id: null, url: null });
    expect(source.getSnapshot()).toBe(source.getSnapshot());
  });

  it("shows a stored image once the browser has read it", async () => {
    const { source, preload } = createSource();
    const listener = vi.fn();
    source.subscribe(listener);

    await source.show("bg-1");

    expect(preload).toHaveBeenCalledWith("blob:1");
    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: "blob:1" });
    expect(listener).toHaveBeenCalledOnce();
  });

  it("loads an image once while it stays chosen", async () => {
    const { source, load } = createSource();

    await source.show("bg-1");
    await source.show("bg-1");

    expect(load).toHaveBeenCalledOnce();
    expect(source.getSnapshot().url).toBe("blob:1");
  });

  it("keeps the current image up until the next one is ready, then releases it", async () => {
    const next = deferred<{ blob: Blob } | null>();
    const { source, revokeObjectUrl } = createSource({
      load: async (id) => (id === "bg-2" ? next.promise : image()),
    });
    await source.show("bg-1");
    const seen: Array<[url: string | null, released: number]> = [];
    source.subscribe(() =>
      seen.push([source.getSnapshot().url, revokeObjectUrl.mock.calls.length]),
    );

    const showing = source.show("bg-2");

    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: "blob:1" });
    next.resolve(image());
    await showing;
    expect(source.getSnapshot()).toEqual({ id: "bg-2", url: "blob:2" });
    expect(seen).toEqual([["blob:2", 0]]);
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
  });

  it("drops an image that was replaced while it was still loading", async () => {
    const first = deferred<{ blob: Blob } | null>();
    const { source, createObjectUrl } = createSource({
      load: async (id) => (id === "bg-1" ? first.promise : image()),
    });

    const showingFirst = source.show("bg-1");
    await source.show("bg-2");
    first.resolve(image());
    await showingFirst;

    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(source.getSnapshot()).toEqual({ id: "bg-2", url: "blob:1" });
  });

  it("releases an image that was replaced while the browser was reading it", async () => {
    const firstRead = deferred<void>();
    const { source, createObjectUrl, revokeObjectUrl } = createSource({
      preload: (url) => (url === "blob:1" ? firstRead.promise : Promise.resolve()),
    });

    const showingFirst = source.show("bg-1");
    await vi.waitFor(() => expect(createObjectUrl).toHaveBeenCalledOnce());
    await source.show("bg-2");
    firstRead.resolve();
    await showingFirst;

    expect(source.getSnapshot()).toEqual({ id: "bg-2", url: "blob:2" });
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
  });

  it("clears the background and releases its image", async () => {
    const { source, revokeObjectUrl } = createSource();
    await source.show("bg-1");

    await source.show(null);

    expect(source.getSnapshot()).toEqual({ id: null, url: null });
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
  });

  it("shows nothing for an image this client no longer holds", async () => {
    const { source, revokeObjectUrl } = createSource({
      load: async (id) => (id === "bg-1" ? image() : null),
    });
    await source.show("bg-1");

    await source.show("bg-missing");

    expect(source.getSnapshot()).toEqual({ id: "bg-missing", url: null });
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
  });

  it("shows nothing for an image the browser cannot read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { source, revokeObjectUrl } = createSource({
      preload: async () => {
        throw new Error("The chat background image could not be read.");
      },
    });

    await source.show("bg-1");

    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: null });
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:1");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("keeps the image on screen when it is chosen again during a switch away", async () => {
    const next = deferred<{ blob: Blob } | null>();
    const { source, load, createObjectUrl, revokeObjectUrl } = createSource({
      load: async (id) => (id === "bg-2" ? next.promise : image()),
    });
    await source.show("bg-1");

    const switching = source.show("bg-2");
    await source.show("bg-1");
    next.resolve(image());
    await switching;

    expect(load).toHaveBeenCalledTimes(2);
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: "blob:1" });
  });

  it.each([
    ["could not be read from storage", { failLoad: true }],
    ["could not be read by the browser", { failLoad: false }],
  ])("tries again for an image that %s", async (_, { failLoad }) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let attempts = 0;
    const { source } = createSource({
      load: async () => (failLoad && ++attempts === 1 ? null : image()),
      preload: async (url) => {
        if (!failLoad && url === "blob:1") throw new Error("Not readable yet.");
      },
    });
    await source.show("bg-1");
    expect(source.getSnapshot().url).toBeNull();

    await source.show("bg-1");

    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: failLoad ? "blob:1" : "blob:2" });
    vi.mocked(console.warn).mockRestore();
  });

  it("loads an image again when it is chosen after being cleared", async () => {
    const { source, load } = createSource();
    await source.show("bg-1");
    await source.show(null);

    await source.show("bg-1");

    expect(load).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot()).toEqual({ id: "bg-1", url: "blob:2" });
  });

  it("stops notifying a subscriber once it unsubscribes", async () => {
    const { source } = createSource();
    const listener = vi.fn();
    const unsubscribe = source.subscribe(listener);
    unsubscribe();

    await source.show("bg-1");

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("chat background image state", () => {
  it("is none when no image is chosen", () => {
    expect(readChatBackgroundImageState({ id: "bg-1", url: "blob:1" }, null)).toEqual({
      status: "none",
    });
  });

  it("is loading until the snapshot is about the chosen image, with the one still shown", () => {
    expect(readChatBackgroundImageState({ id: null, url: null }, "bg-1")).toEqual({
      status: "loading",
      previousUrl: null,
    });
    expect(readChatBackgroundImageState({ id: "bg-1", url: "blob:1" }, "bg-2")).toEqual({
      status: "loading",
      previousUrl: "blob:1",
    });
  });

  it("is ready with the URL of the chosen image", () => {
    expect(readChatBackgroundImageState({ id: "bg-1", url: "blob:1" }, "bg-1")).toEqual({
      status: "ready",
      url: "blob:1",
    });
  });

  it("is missing when the chosen image could not be shown", () => {
    expect(readChatBackgroundImageState({ id: "bg-1", url: null }, "bg-1")).toEqual({
      status: "missing",
    });
  });
});
