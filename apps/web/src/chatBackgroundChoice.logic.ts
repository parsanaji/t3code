/**
 * Choosing and clearing the chat background. A change stores the image, then names it in
 * client settings, and only then deletes the images nothing names, so a failed step keeps
 * the previous background. Changes run one at a time: deleting what a finished choice
 * replaced must never catch an image that a newer choice just stored.
 */

import type {
  ChatBackgroundImageFailureReason,
  SaveChatBackgroundImageResult,
} from "./chatBackgroundImages.logic";

/** `not-saved`: the image was stored, but client settings could not be written. */
export type ChatBackgroundChoiceFailureReason = ChatBackgroundImageFailureReason | "not-saved";

export type ChooseChatBackgroundResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ChatBackgroundChoiceFailureReason };

export function createChatBackgroundChoice({
  save,
  setImageId,
  prune,
  remove,
}: {
  /** Stores a picked file; never rejects. */
  save: (file: File) => Promise<SaveChatBackgroundImageResult>;
  /**
   * Writes the chosen id to client settings once they have loaded, and resolves
   * with the id it replaced. Rejects when the settings could not be written.
   */
  setImageId: (id: string | null) => Promise<string | null>;
  /** Deletes every stored image but `keepId`; never rejects. */
  prune: (keepId: string) => Promise<void>;
  /** Deletes one stored image; never rejects. */
  remove: (id: string) => Promise<void>;
}) {
  let queue: Promise<unknown> = Promise.resolve();

  function runAfterPrevious<A>(change: () => Promise<A>): Promise<A> {
    const result = queue.then(change);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    choose: (file: File): Promise<ChooseChatBackgroundResult> =>
      runAfterPrevious(async () => {
        const saved = await save(file);
        if (!saved.ok) return saved;
        try {
          await setImageId(saved.image.id);
        } catch (cause) {
          console.warn("Could not save the chat background setting.", cause);
          await remove(saved.image.id);
          return { ok: false, reason: "not-saved" };
        }
        await prune(saved.image.id);
        return { ok: true };
      }),

    /** Resolves false when the setting could not be written; the image then stays. */
    clear: (): Promise<boolean> =>
      runAfterPrevious(async () => {
        let replacedId: string | null;
        try {
          replacedId = await setImageId(null);
        } catch (cause) {
          console.warn("Could not save the chat background setting.", cause);
          return false;
        }
        if (replacedId !== null) await remove(replacedId);
        return true;
      }),
  };
}

export type ChatBackgroundChoice = ReturnType<typeof createChatBackgroundChoice>;

export function describeChatBackgroundFailure(
  reason: ChatBackgroundChoiceFailureReason,
  fileName: string,
): string {
  switch (reason) {
    case "unsupported":
      return `'${fileName}' is not an image that can be used as a background.`;
    case "too-large":
      return `'${fileName}' is too large to use, even after compression.`;
    case "unreadable":
      return `'${fileName}' could not be read as an image.`;
    case "storage":
      return `'${fileName}' could not be stored on this device.`;
    case "not-saved":
      return "The background could not be saved. Try again.";
  }
}
