/**
 * Choosing and clearing the chat background. A change stores the image, then names it in
 * client settings, and only then deletes the images nothing names, so a failed step keeps
 * the previous background. Changes run one at a time, across windows too: deleting what a
 * finished change replaced must never catch an image that a newer choice just stored.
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
  exclusive,
}: {
  /** Stores a picked file; never rejects. */
  save: (file: File) => Promise<SaveChatBackgroundImageResult>;
  /**
   * Writes the chosen id to client settings once they have loaded. Rejects when
   * the settings could not be written.
   */
  setImageId: (id: string | null) => Promise<void>;
  /** Deletes every stored image but `keepId`, or all of them for null; never rejects. */
  prune: (keepId: string | null) => Promise<void>;
  /** Deletes one stored image; never rejects. */
  remove: (id: string) => Promise<void>;
  /** Runs `change` while no other window runs one; they share the stored images. */
  exclusive: <A>(change: () => Promise<A>) => Promise<A>;
}) {
  let queue: Promise<unknown> = Promise.resolve();

  function runAfterPrevious<A>(change: () => Promise<A>): Promise<A> {
    const result = queue.then(() => exclusive(change));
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
        try {
          await setImageId(null);
        } catch (cause) {
          console.warn("Could not save the chat background setting.", cause);
          return false;
        }
        // Every image, not only the one this window last named: another window
        // may have chosen since, and a delete that failed earlier gets another go.
        await prune(null);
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
