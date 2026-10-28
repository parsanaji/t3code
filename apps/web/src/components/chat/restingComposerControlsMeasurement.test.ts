import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveRestingComposerControlsLayout,
  resolveRestingComposerControlsNaturalWidth,
} from "../composerFooterLayout";
import { measureRestingComposerControls } from "./restingComposerControlsMeasurement";

function measurePicker(input: { pinnedWidths: readonly number[] }) {
  const label = { clientWidth: 0, scrollWidth: 160 };
  const picker = {
    getBoundingClientRect: () => ({ width: 52 }),
    querySelector: () => label,
  };
  const controls = {
    querySelector: (selector: string) => {
      if (selector === "[data-chat-provider-model-picker]") return picker;
      if (selector === "[data-resting-controls-overflow]") {
        return { getBoundingClientRect: () => ({ width: 24 }) };
      }
      return null;
    },
    querySelectorAll: (selector: string) =>
      selector === "[data-resting-controls-pinned]"
        ? input.pinnedWidths.map((width) => ({ getBoundingClientRect: () => ({ width }) }))
        : [
            {
              dataset: {},
              querySelectorAll: () => [],
              getBoundingClientRect: () => ({ width: 140 }),
            },
          ],
  };
  vi.stubGlobal("getComputedStyle", (element: unknown) => {
    if (element === label) return { flexGrow: "0" };
    if (element === picker) return { minWidth: "52px", maxWidth: "none" };
    return { columnGap: "4px" };
  });
  return measureRestingComposerControls(controls as unknown as HTMLElement)!;
}

afterEach(() => vi.unstubAllGlobals());

describe("measureRestingComposerControls", () => {
  it("keeps a pinned control in the fixed width so trailing blocks overflow first", () => {
    const measurement = measurePicker({ pinnedWidths: [40] });

    expect(measurement.naturalFixedWidth).toBe(96);
    expect(measurement.minimumFixedWidth).toBe(96);
    expect(resolveRestingComposerControlsNaturalWidth(measurement)).toBe(240);
    expect(resolveRestingComposerControlsLayout({ ...measurement, hostWidth: 200 })).toEqual({
      hiddenCount: 1,
      iconOnlyCount: 1,
      visible: true,
    });
  });

  it("ignores a pinned control that takes no room", () => {
    expect(measurePicker({ pinnedWidths: [0] }).naturalFixedWidth).toBe(52);
  });
});
