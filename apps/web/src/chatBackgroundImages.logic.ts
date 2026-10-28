/**
 * The image behind the conversation. Each client keeps the picked image in its
 * own IndexedDB (see `chatBackgroundImages.ts`), because an image is too large
 * for the settings document; client settings hold only the id of the one in
 * use, so an image this client does not hold simply shows no background.
 */

import { normalizeComposerImageFileMimeType } from "./components/chat/composerAttachmentFiles";
import { type CompressImageFileResult, isHeicImageFile } from "./lib/imageCompression";

/**
 * Wallpapers within both limits are kept byte for byte. Heavier files go
 * through the attachment pipeline's downscale, and anything wider than a 4K
 * screen is shrunk to it, so every launch stays quick to paint.
 */
export const CHAT_BACKGROUND_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const CHAT_BACKGROUND_MAX_EDGE = 3840;

export interface ChatBackgroundImage {
  readonly id: string;
  readonly blob: Blob;
  /** The picked file's name, shown in settings. */
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** ISO timestamp. */
  readonly savedAt: string;
}

export interface ChatBackgroundImageStorage {
  /** Whatever the database holds under `id`; the store checks it is an image. */
  readonly get: (id: string) => Promise<unknown>;
  readonly put: (image: ChatBackgroundImage) => Promise<void>;
  readonly keys: () => Promise<ReadonlyArray<string>>;
  readonly remove: (id: string) => Promise<void>;
}

export type ChatBackgroundImageFailureReason =
  | "unsupported"
  | "too-large"
  | "unreadable"
  | "storage";

export type SaveChatBackgroundImageResult =
  | { readonly ok: true; readonly image: ChatBackgroundImage }
  | { readonly ok: false; readonly reason: ChatBackgroundImageFailureReason };

/** Raster images only: browsers will not decode SVG into a bitmap. */
function isChatBackgroundImageFile(file: Pick<File, "name" | "type">): boolean {
  const type = file.type.toLowerCase();
  return isHeicImageFile(file) || (type.startsWith("image/") && type !== "image/svg+xml");
}

function isChatBackgroundImage(value: unknown): value is ChatBackgroundImage {
  return (
    typeof value === "object" &&
    value !== null &&
    "blob" in value &&
    value.blob instanceof Blob &&
    "id" in value &&
    typeof value.id === "string"
  );
}

type ImageSize = { width: number; height: number };

/** `size` scaled down so its long edge is `maxEdge`, or `size` itself when it fits. */
function fitWithinEdge(size: ImageSize, maxEdge: number): ImageSize {
  const scale = maxEdge / Math.max(size.width, size.height);
  if (scale >= 1) return size;
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

export function createChatBackgroundImageStore(dependencies: {
  readonly storage: ChatBackgroundImageStorage;
  /** Converts and shrinks the picked file; the composer's attachment pipeline. */
  readonly prepare: (file: File) => Promise<CompressImageFileResult>;
  /** Decodes an image, so a broken file fails here, not as a blank chat. */
  readonly measure: (blob: Blob) => Promise<ImageSize>;
  /** Re-encodes an image at `size`, which keeps its aspect ratio. */
  readonly downscale: (blob: Blob, size: ImageSize) => Promise<Blob>;
  readonly createId: () => string;
  readonly now: () => string;
}) {
  const { storage } = dependencies;

  /** Deleting is best effort: an image left behind goes with the next prune. */
  const removeQuietly = async (id: string) => {
    try {
      await storage.remove(id);
    } catch (cause) {
      console.warn("Could not delete a chat background image.", cause);
    }
  };

  return {
    save: async (picked: File): Promise<SaveChatBackgroundImageResult> => {
      const file = normalizeComposerImageFileMimeType(picked);
      if (!isChatBackgroundImageFile(file)) {
        return { ok: false, reason: "unsupported" };
      }

      let blob: Blob;
      let size: ImageSize;
      try {
        const prepared = await dependencies.prepare(file);
        if (!prepared.ok) {
          return { ok: false, reason: prepared.reason };
        }
        blob = prepared.file;
        size = await dependencies.measure(blob);
      } catch (cause) {
        console.warn("Could not read the picked chat background image.", cause);
        return { ok: false, reason: "unreadable" };
      }

      const fitted = fitWithinEdge(size, CHAT_BACKGROUND_MAX_EDGE);
      if (fitted !== size) {
        try {
          blob = await dependencies.downscale(blob, fitted);
          size = fitted;
        } catch (cause) {
          console.warn("Could not shrink the chat background image.", cause);
          return { ok: false, reason: "too-large" };
        }
      }

      const image: ChatBackgroundImage = {
        id: dependencies.createId(),
        blob,
        name: picked.name,
        width: size.width,
        height: size.height,
        savedAt: dependencies.now(),
      };
      try {
        await storage.put(image);
      } catch (cause) {
        console.warn("Could not store the chat background image.", cause);
        return { ok: false, reason: "storage" };
      }
      return { ok: true, image };
    },

    /** The image, or `null` when this client cannot show it; never rejects. */
    load: async (id: string): Promise<ChatBackgroundImage | null> => {
      let stored: unknown;
      try {
        stored = await storage.get(id);
      } catch (cause) {
        console.warn("Could not read the chat background image.", cause);
        return null;
      }
      if (stored === undefined) return null;
      if (!isChatBackgroundImage(stored)) {
        console.warn("Ignoring a chat background record that is not an image.", { id });
        return null;
      }
      return stored;
    },

    /**
     * Drops every stored image but `keepId`, or all of them for null. Call it
     * only once client settings have hydrated and saved `keepId`: the decoded
     * defaults name no image, and pruning against them would delete the user's.
     */
    prune: async (keepId: string | null): Promise<void> => {
      let ids: ReadonlyArray<string>;
      try {
        ids = await storage.keys();
      } catch (cause) {
        console.warn("Could not list chat background images.", cause);
        return;
      }
      await Promise.all(ids.filter((id) => id !== keepId).map(removeQuietly));
    },

    /** Deletes one image, such as the one replaced or cleared in settings. */
    remove: removeQuietly,
  };
}

export type ChatBackgroundImageStore = ReturnType<typeof createChatBackgroundImageStore>;
