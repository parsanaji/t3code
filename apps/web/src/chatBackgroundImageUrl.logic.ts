/**
 * Hands the chat background to the page as an object URL. Only one background
 * is on screen at a time, so a single URL outlives chat remounts (a thread
 * switch must not flash) and is released once another image has replaced it or
 * the background is cleared.
 */

export interface ChatBackgroundImageUrlSnapshot {
  /** The image the URL shows, or a chosen image that could not be shown. */
  readonly id: string | null;
  readonly url: string | null;
}

export interface ChatBackgroundImageUrlSource {
  getSnapshot(): ChatBackgroundImageUrlSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Shows the image with this id, or no background for null. The snapshot keeps
   * the current image until the next one has loaded. Choosing the same id again
   * is a no-op, unless it could not be shown last time.
   */
  show(id: string | null): Promise<void>;
}

export type ChatBackgroundImageState =
  | { readonly status: "none" }
  /** `previousUrl`: the image still on screen until this one has loaded. */
  | { readonly status: "loading"; readonly previousUrl: string | null }
  | { readonly status: "ready"; readonly url: string }
  /** This client does not hold the chosen image, or cannot read it. */
  | { readonly status: "missing" };

/** What the snapshot says about the image with this id. */
export function readChatBackgroundImageState(
  snapshot: ChatBackgroundImageUrlSnapshot,
  id: string | null,
): ChatBackgroundImageState {
  if (id === null) return { status: "none" };
  // Until the snapshot is about this image, it still shows the one before.
  if (snapshot.id !== id) return { status: "loading", previousUrl: snapshot.url };
  return snapshot.url === null ? { status: "missing" } : { status: "ready", url: snapshot.url };
}

const NO_BACKGROUND: ChatBackgroundImageUrlSnapshot = { id: null, url: null };

export function createChatBackgroundImageUrlSource({
  load,
  preload,
  createObjectUrl,
  revokeObjectUrl,
}: {
  /** Never rejects; null when this client no longer holds the image. */
  load: (id: string) => Promise<{ readonly blob: Blob } | null>;
  /** Resolves once the browser has read the image; rejects when it cannot. */
  preload: (url: string) => Promise<void>;
  createObjectUrl: (blob: Blob) => string;
  revokeObjectUrl: (url: string) => void;
}): ChatBackgroundImageUrlSource {
  let snapshot = NO_BACKGROUND;
  let chosenId: string | null = null;
  const listeners = new Set<() => void>();

  function publish(next: ChatBackgroundImageUrlSnapshot) {
    const previousUrl = snapshot.url;
    snapshot = next;
    for (const listener of listeners) listener();
    // Subscribers re-render from the new snapshot; an image already painted
    // stays on screen after its URL is revoked.
    if (previousUrl !== null && previousUrl !== next.url) revokeObjectUrl(previousUrl);
  }

  async function present(id: string) {
    const image = await load(id);
    if (chosenId !== id) return;
    if (image !== null) {
      const url = createObjectUrl(image.blob);
      const readable = await preload(url).then(
        () => true,
        (error: unknown) => {
          console.warn("Could not read the chat background image.", error);
          return false;
        },
      );
      if (readable && chosenId === id) {
        publish({ id, url });
        return;
      }
      revokeObjectUrl(url);
      if (chosenId !== id) return;
    }
    // Nothing to show. Forget the choice so the next request (the chat
    // mounting again, say) tries once more rather than trusting a failed read.
    chosenId = null;
    publish({ id, url: null });
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async show(id) {
      if (id === chosenId) return;
      chosenId = id;
      if (id === null) {
        publish(NO_BACKGROUND);
        return;
      }
      // Still on screen because the switch away had not finished: keep it.
      if (id === snapshot.id && snapshot.url !== null) return;
      await present(id);
    },
  };
}
