import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  update: vi.fn(),
  confirm: vi.fn(),
  clearChatBackground: vi.fn(),
}));

vi.mock(import("../../hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () =>
    ({
      theme: "system",
      followSystem: true,
      themeHalves: null,
      setTheme: vi.fn(),
      setFollowSystem: vi.fn(),
      setThemeHalf: vi.fn(),
      clearThemeHalves: vi.fn(),
    }) as never,
  readThemePreference: () => "system",
  readThemeHalves: () => null,
  readAppearanceModePreference: () => "system",
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings!) as never,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }) as never,
}));
vi.mock(import("../../chatBackgroundChoice"), () => ({
  chatBackgroundChoice: { clear: state.clearChatBackground } as never,
}));

import { useSettingsRestore } from "./SettingsPanels";

type SettingsRestore = ReturnType<typeof useSettingsRestore>;

function Probe(props: { onResult: (restore: SettingsRestore) => void }) {
  props.onResult(useSettingsRestore());
  return null;
}

function setup(settings: UnifiedSettings) {
  vi.clearAllMocks();
  state.settings = settings;
  state.confirm.mockResolvedValue(true);
  state.clearChatBackground.mockResolvedValue(true);
}

async function renderRestore() {
  let restore: SettingsRestore | undefined;
  const screen = await render(<Probe onResult={(next) => (restore = next)} />);
  return {
    ...screen,
    get restore() {
      return restore!;
    },
  };
}

describe("restoring the chat background settings", () => {
  it.each([
    ["chatBackgroundOpacity", 80, "Background opacity"],
    ["chatBackgroundBlur", 12, "Background blur"],
  ] as const)("restores %s when it is the only changed setting", async (key, value, label) => {
    setup({ ...DEFAULT_UNIFIED_SETTINGS, [key]: value });
    await using screen = await renderRestore();

    expect(screen.restore.changedSettingLabels).toEqual([label]);
    await act(() => screen.restore.restoreDefaults());

    expect(state.update.mock.calls[0]?.[0][key]).toBe(DEFAULT_UNIFIED_SETTINGS[key]);
    expect(state.clearChatBackground).not.toHaveBeenCalled();
  });

  it("removes the chat background image, so it does not stay stored", async () => {
    setup({ ...DEFAULT_UNIFIED_SETTINGS, chatBackgroundImageId: "chat-background-1" });
    await using screen = await renderRestore();

    expect(screen.restore.changedSettingLabels).toEqual(["Chat background"]);
    await act(() => screen.restore.restoreDefaults());

    expect(state.clearChatBackground).toHaveBeenCalledOnce();
    // Cleared by the removal, which needs the id the settings still name.
    expect(state.update.mock.calls[0]?.[0]).not.toHaveProperty("chatBackgroundImageId");
  });
});
