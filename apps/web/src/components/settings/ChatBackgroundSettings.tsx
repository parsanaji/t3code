import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_CHAT_BACKGROUND_BLUR,
  MAX_CHAT_BACKGROUND_OPACITY,
  MIN_CHAT_BACKGROUND_BLUR,
  MIN_CHAT_BACKGROUND_OPACITY,
} from "@t3tools/contracts";
import { ImageIcon, Trash2Icon } from "lucide-react";
import { type CSSProperties, type DragEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { chatBackgroundChoice } from "~/chatBackgroundChoice";
import { describeChatBackgroundFailure } from "~/chatBackgroundChoice.logic";
import { useChatBackgroundImage } from "~/hooks/useChatBackgroundImage";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** The preview is about a tenth of a chat's width, so its blur is too. */
const PREVIEW_BLUR_SCALE = 0.1;

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

export function ChatBackgroundSettingsSection() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const imageId = settings.chatBackgroundImageId;
  // Also loads the image ahead of the chat, so it is up the moment the chat opens.
  const image = useChatBackgroundImage(imageId);
  const controlsRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chooseButtonRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState<"choose" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);

  /**
   * Runs a change with the buttons disabled; `change` resolves with the error to
   * show, if any. Disabling the focused button drops keyboard focus to the page,
   * so it comes back afterwards, unless the user has moved it on meanwhile.
   */
  const runChange = async (
    kind: "choose" | "remove",
    change: () => Promise<string | null>,
    unexpectedError: string,
  ) => {
    const focused = document.activeElement;
    const hadFocus = focused instanceof HTMLElement && !!controlsRef.current?.contains(focused);
    setPending(kind);
    setError(null);
    try {
      setError(await change());
    } catch (cause) {
      console.error("Could not change the chat background.", cause);
      setError(unexpectedError);
    } finally {
      // Re-enabled right away, so focus can land on it below.
      flushSync(() => setPending(null));
      const lostFocus = document.activeElement === null || document.activeElement === document.body;
      // The remove button is gone after a removal; Choose stands in for it.
      if (hadFocus && lostFocus) (focused.isConnected ? focused : chooseButtonRef.current)?.focus();
    }
  };

  const choose = (file: File) =>
    runChange(
      "choose",
      async () => {
        const result = await chatBackgroundChoice.choose(file);
        return result.ok ? null : describeChatBackgroundFailure(result.reason, file.name);
      },
      describeChatBackgroundFailure("not-saved", file.name),
    );

  const remove = () => {
    const failure = "The background could not be removed. Try again.";
    return runChange(
      "remove",
      async () => ((await chatBackgroundChoice.clear()) ? null : failure),
      failure,
    );
  };

  const status = error ? (
    <p role="alert" className="text-destructive">
      {error}
    </p>
  ) : image.status === "missing" ? (
    "This image could not be loaded on this device. Choose one to show it here."
  ) : null;

  return (
    <SettingsSection id="appearance-chat-background" title="Chat background">
      <SettingsRow
        {...searchableSetting("chat-background")}
        description="Show a picture behind the conversation. It stays on this device."
        status={status}
        control={
          <div ref={controlsRef} className="flex items-center gap-2">
            <ChatBackgroundPreview
              // A replaced image stays up until the new one has loaded, so the
              // preview never blinks empty in between.
              url={
                image.status === "ready"
                  ? image.url
                  : image.status === "loading"
                    ? image.previousUrl
                    : null
              }
              empty={image.status === "none" || image.status === "missing"}
              opacity={settings.chatBackgroundOpacity}
              blur={settings.chatBackgroundBlur}
              isDropTarget={isDropTarget}
              onDragOver={(event) => {
                if (!hasFiles(event) || pending !== null) return;
                event.preventDefault();
                setIsDropTarget(true);
              }}
              onDragLeave={(event) => {
                // Ignore moves between children of the drop zone.
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setIsDropTarget(false);
              }}
              onDrop={(event) => {
                if (!hasFiles(event)) return;
                event.preventDefault();
                setIsDropTarget(false);
                const file = event.dataTransfer.files[0];
                if (file && pending === null) void choose(file);
              }}
            />
            <input
              ref={fileInputRef}
              accept="image/*,.heic,.heif"
              className="hidden"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void choose(file);
              }}
              type="file"
            />
            <Button
              ref={chooseButtonRef}
              size="sm"
              variant="outline"
              disabled={pending !== null}
              onClick={() => fileInputRef.current?.click()}
            >
              {pending === "choose" ? "Saving…" : imageId === null ? "Choose image…" : "Replace…"}
            </Button>
            {imageId !== null ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost-destructive"
                      aria-label="Remove chat background"
                      disabled={pending !== null}
                      onClick={() => void remove()}
                    />
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup>Remove background</TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        }
      />

      {/* Strength and blur only mean something once there is a picture. */}
      {imageId !== null ? (
        <>
          <SettingsRow
            {...searchableSetting("setting-chat-background-opacity")}
            description="How strongly the picture shows behind messages."
            resetAction={
              settings.chatBackgroundOpacity !== DEFAULT_UNIFIED_SETTINGS.chatBackgroundOpacity ? (
                <SettingResetButton
                  label="background opacity"
                  onClick={() =>
                    updateSettings({
                      chatBackgroundOpacity: DEFAULT_UNIFIED_SETTINGS.chatBackgroundOpacity,
                    })
                  }
                />
              ) : null
            }
            control={
              <ChatBackgroundSlider
                id="chat-background-opacity"
                label="Background opacity"
                min={MIN_CHAT_BACKGROUND_OPACITY}
                max={MAX_CHAT_BACKGROUND_OPACITY}
                step={5}
                unit="%"
                value={settings.chatBackgroundOpacity}
                onChange={(chatBackgroundOpacity) => updateSettings({ chatBackgroundOpacity })}
              />
            }
          />
          <SettingsRow
            {...searchableSetting("setting-chat-background-blur")}
            description="Soften the picture so messages stand out."
            resetAction={
              settings.chatBackgroundBlur !== DEFAULT_UNIFIED_SETTINGS.chatBackgroundBlur ? (
                <SettingResetButton
                  label="background blur"
                  onClick={() =>
                    updateSettings({
                      chatBackgroundBlur: DEFAULT_UNIFIED_SETTINGS.chatBackgroundBlur,
                    })
                  }
                />
              ) : null
            }
            control={
              <ChatBackgroundSlider
                id="chat-background-blur"
                label="Background blur"
                min={MIN_CHAT_BACKGROUND_BLUR}
                max={MAX_CHAT_BACKGROUND_BLUR}
                step={1}
                unit=" px"
                value={settings.chatBackgroundBlur}
                onChange={(chatBackgroundBlur) => updateSettings({ chatBackgroundBlur })}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}

/** A small chat over the picture, at the chosen strength, to judge readability. */
function ChatBackgroundPreview({
  url,
  empty,
  opacity,
  blur,
  isDropTarget,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  url: string | null;
  /** No picture to show: none is chosen, or this device cannot load it. */
  empty: boolean;
  opacity: number;
  blur: number;
  isDropTarget: boolean;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      aria-hidden
      data-chat-background-preview=""
      className={cn(
        "relative h-14 w-24 shrink-0 overflow-hidden rounded-lg border border-border bg-background shadow-xs/5",
        empty && "border-dashed",
        isDropTarget && "ring-2 ring-ring ring-inset",
      )}
      style={
        {
          "--chat-background-opacity": `${opacity}%`,
          "--chat-background-blur": `${blur * PREVIEW_BLUR_SCALE}px`,
        } as CSSProperties
      }
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {url === null ? (
        empty && <ImageIcon className="absolute inset-0 m-auto size-4 text-muted-foreground/60" />
      ) : (
        <>
          <span
            className={cn(
              "absolute bg-cover bg-center opacity-(--chat-background-opacity)",
              blur > 0
                ? "-inset-[calc(var(--chat-background-blur)*2)] blur-(--chat-background-blur)"
                : "inset-0",
            )}
            style={{ backgroundImage: `url("${url}")` }}
          />
          <span className="absolute inset-x-2 top-2 flex flex-col gap-1">
            <span className="h-1.5 w-7 self-end rounded-full bg-muted" />
            <span className="h-0.5 w-14 rounded-full bg-foreground/45" />
            <span className="h-0.5 w-10 rounded-full bg-foreground/35" />
          </span>
          <span className="surface-glass absolute inset-x-2 bottom-1.5 h-2.5 rounded-sm border border-border/70" />
        </>
      )}
    </div>
  );
}

function ChatBackgroundSlider({
  id,
  label,
  min,
  max,
  step,
  unit,
  value,
  onChange,
}: {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const ratio = (value - min) / (max - min);
  return (
    <div className="flex w-full items-center gap-3 sm:w-52">
      <output
        className="min-w-14 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
        htmlFor={id}
      >
        {value}
        {unit}
      </output>
      <input
        aria-label={label}
        className="settings-slider min-w-0 flex-1"
        id={id}
        max={max}
        min={min}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isInteger(next) && next >= min && next <= max) onChange(next);
        }}
        step={step}
        style={
          {
            "--settings-slider-progress": `${ratio * 100}%`,
            "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
          } as CSSProperties
        }
        type="range"
        value={value}
      />
    </div>
  );
}
