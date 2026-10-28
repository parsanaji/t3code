import { createChatBackgroundChoice } from "./chatBackgroundChoice.logic";
import { chatBackgroundImages } from "./chatBackgroundImages";
import { persistClientSettingsUpdate } from "./hooks/useSettings";

export const chatBackgroundChoice = createChatBackgroundChoice({
  save: (file) => chatBackgroundImages.save(file),
  setImageId: async (id) => {
    let replacedId: string | null = null;
    // Runs on loaded settings and rejects when the write fails, so the id it
    // replaces is the saved one and pruning never trusts a default.
    await persistClientSettingsUpdate((current) => {
      replacedId = current.chatBackgroundImageId;
      return { ...current, chatBackgroundImageId: id };
    });
    return replacedId;
  },
  prune: (keepId) => chatBackgroundImages.prune(keepId),
  remove: (id) => chatBackgroundImages.remove(id),
});
