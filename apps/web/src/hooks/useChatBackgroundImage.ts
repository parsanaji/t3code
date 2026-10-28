import { useEffect, useSyncExternalStore } from "react";

import { chatBackgroundImages } from "~/chatBackgroundImages";
import {
  type ChatBackgroundImageState,
  createChatBackgroundImageUrlSource,
  readChatBackgroundImageState,
} from "~/chatBackgroundImageUrl.logic";

const chatBackgroundImageUrl = createChatBackgroundImageUrlSource({
  load: (id) => chatBackgroundImages.load(id),
  // The load event, not decode(): decode() settles on a rendered frame, so in a
  // window that opens hidden it never does and the background never appears.
  preload: (url) =>
    new Promise((resolve, reject) => {
      const image = new Image();
      image.addEventListener("load", () => resolve(), { once: true });
      image.addEventListener(
        "error",
        () => reject(new Error("The chat background image could not be read.")),
        { once: true },
      );
      image.src = url;
    }),
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
});

/**
 * The chosen chat background. The chat and the settings preview share one
 * loaded image, so an image chosen in settings is already up when the chat
 * opens again.
 */
export function useChatBackgroundImage(id: string | null): ChatBackgroundImageState {
  const snapshot = useSyncExternalStore(
    chatBackgroundImageUrl.subscribe,
    chatBackgroundImageUrl.getSnapshot,
  );
  // oxlint-disable-next-line t3code/react-effect-budget -- Loads the chosen image out of IndexedDB into the shared object URL.
  useEffect(() => {
    void chatBackgroundImageUrl.show(id);
  }, [id]);
  return readChatBackgroundImageState(snapshot, id);
}
