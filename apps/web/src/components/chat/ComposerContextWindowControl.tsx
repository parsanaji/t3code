import { type ContextWindowSnapshot, formatContextWindowTokens } from "~/lib/contextWindow";
import {
  ComposerControl,
  ComposerControlSeparator,
  type ComposerControlSize,
} from "./ComposerControl";
import {
  ContextWindowMeter,
  ContextWindowRing,
  formatContextWindowPercentage,
} from "./ContextWindowMeter";

const PINNED_CLASS_NAME = "flex w-max min-w-max shrink-0 items-center gap-1";

/**
 * Holds the control's footprint while a started thread's usage loads, so the
 * trait and mode blocks do not demote again when it mounts.
 */
export function ComposerContextWindowPlaceholder(props: { size: ComposerControlSize }) {
  return (
    <div
      data-resting-controls-pinned="context-window"
      aria-hidden="true"
      className={PINNED_CLASS_NAME}
    >
      <ComposerControlSeparator size={props.size} />
      <span className={props.size === "xs" ? "h-6 w-13.5" : "h-7 w-17"} />
    </div>
  );
}

/**
 * Context window usage beside the access mode: the meter's ring and the tokens
 * in use, opening the meter's details and compact action on hover.
 *
 * Pinned in the footer controls, so the trait and mode blocks move into the
 * overflow menu around it and the usage stays in view on narrow composers.
 */
export function ComposerContextWindowControl(props: {
  usage: ContextWindowSnapshot;
  size: ComposerControlSize;
  modelDisplayName: string | null;
  onCompact?: (() => void) | undefined;
  compactDisabled: boolean;
  compactDisabledReason: string | null;
}) {
  const { usage, size } = props;
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  const usedPercentage = formatContextWindowPercentage(usage);

  return (
    <div data-resting-controls-pinned="context-window" className={PINNED_CLASS_NAME}>
      <ComposerControlSeparator size={size} />
      <ContextWindowMeter
        usage={usage}
        modelDisplayName={props.modelDisplayName}
        onCompact={props.onCompact}
        compactDisabled={props.compactDisabled}
        compactDisabledReason={props.compactDisabledReason}
        align="start"
        trigger={
          <ComposerControl
            size={size}
            aria-label={`Context window ${usedTokens} tokens used${
              usedPercentage ? `, ${usedPercentage}` : ""
            }`}
          >
            <ContextWindowRing usage={usage} className={size === "xs" ? "size-3" : "size-4"} />
            <span data-composer-control-label className="sr-only tabular-nums sm:not-sr-only">
              {usedTokens}
            </span>
          </ComposerControl>
        }
      />
    </div>
  );
}
