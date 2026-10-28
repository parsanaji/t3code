import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";

import { chatBackgroundImages } from "~/chatBackgroundImages";
import { createChatBackgroundImageUrlSource } from "~/chatBackgroundImageUrl.logic";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";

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

/** Object URL of the chosen chat background, or null when there is none to show. */
export function useChatBackgroundImageUrl(id: string | null): string | null {
  const snapshot = useSyncExternalStore(
    chatBackgroundImageUrl.subscribe,
    chatBackgroundImageUrl.getSnapshot,
  );
  // oxlint-disable-next-line t3code/react-effect-budget -- Loads the chosen image out of IndexedDB into the shared object URL.
  useEffect(() => {
    void chatBackgroundImageUrl.show(id);
  }, [id]);
  // Only the chosen image: after a change made while the chat was closed, the
  // replaced image must not flash up while the new one loads.
  return snapshot.id === id ? snapshot.url : null;
}

/**
 * The chosen image behind the conversation, drawn at the chosen strength over
 * the theme background so text on it stays readable. While it is up, the
 * conversation's own surfaces turn clear (see `[data-chat-background]` in
 * index.css). Renders nothing without an image.
 */
export function ChatBackgroundLayer() {
  const imageId = useClientSettings((settings) => settings.chatBackgroundImageId);
  const opacity = useClientSettings((settings) => settings.chatBackgroundOpacity);
  const blur = useClientSettings((settings) => settings.chatBackgroundBlur);
  const url = useChatBackgroundImageUrl(imageId);
  // An image already up when the chat remounts (a thread switch) stays put;
  // only one that arrives later fades in.
  const [urlAtMount] = useState(url);
  if (url === null) return null;
  return (
    <div
      aria-hidden
      data-chat-background
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={
        {
          "--chat-background-opacity": `${opacity}%`,
          "--chat-background-blur": `${blur}px`,
        } as CSSProperties
      }
    >
      <div
        key={url}
        className={cn(
          "absolute bg-cover bg-center opacity-(--chat-background-opacity)",
          // Blur also fades the image's own edges, so it overhangs the pane to hide them.
          blur > 0
            ? "-inset-[calc(var(--chat-background-blur)*2)] blur-(--chat-background-blur)"
            : "inset-0",
          url !== urlAtMount &&
            "transition-opacity duration-300 ease-out starting:opacity-0 motion-reduce:transition-none",
        )}
        style={{ backgroundImage: `url("${url}")` }}
      />
    </div>
  );
}
