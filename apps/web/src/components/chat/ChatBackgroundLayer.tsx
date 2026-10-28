import { type CSSProperties, useState } from "react";

import { useChatBackgroundImage } from "~/hooks/useChatBackgroundImage";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";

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
  const image = useChatBackgroundImage(imageId);
  // Only the chosen image: after a change made while the chat was closed, the
  // replaced image must not flash up while the new one loads.
  const url = image.status === "ready" ? image.url : null;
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
