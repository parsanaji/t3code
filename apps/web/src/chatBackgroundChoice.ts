import { createChatBackgroundChoice } from "./chatBackgroundChoice.logic";
import { chatBackgroundImages } from "./chatBackgroundImages";
import { persistClientSettingsUpdate } from "./hooks/useSettings";

export const chatBackgroundChoice = createChatBackgroundChoice({
  save: (file) => chatBackgroundImages.save(file),
  // Waits for settings to load and rejects when the write fails, so nothing is
  // pruned against the defaults or against an id that was never saved.
  setImageId: async (id) => {
    await persistClientSettingsUpdate((current) => ({ ...current, chatBackgroundImageId: id }));
  },
  prune: (keepId) => chatBackgroundImages.prune(keepId),
  remove: (id) => chatBackgroundImages.remove(id),
  // Web Locks exist only in secure contexts; elsewhere this window's queue is all.
  exclusive: (change) =>
    "locks" in navigator ? navigator.locks.request("t3code:chat-background", change) : change(),
});
