import { useNavigate } from "@tanstack/react-router";
import { MicIcon } from "lucide-react";
import type { PointerEventHandler } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import type { VoiceDictationStatus } from "./useVoiceDictation";
import { formatRecordingDuration } from "./voiceDictation.logic";

// Keep the caret in the editor: the transcript lands where the user was typing.
const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

/**
 * The composer's microphone. Idle shows a mic; a recording shows a pulsing dot
 * and the elapsed time (click to stop and transcribe); transcribing spins.
 * Without an API key the click opens Settings instead of the microphone.
 */
export function ComposerDictationButton(props: {
  status: VoiceDictationStatus;
  elapsedMs: number;
  configured: boolean;
  shortcutLabel: string | null;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const { status, elapsedMs, configured, shortcutLabel, disabled = false, onToggle } = props;
  const navigate = useNavigate();
  const shortcutSuffix = shortcutLabel ? ` (${shortcutLabel})` : "";

  if (status === "transcribing") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-sm"
              className="size-7"
              disabled
              aria-label="Transcribing dictation"
              data-composer-dictation="transcribing"
            />
          }
        >
          <Spinner size="sm" />
        </TooltipTrigger>
        <TooltipPopup>Transcribing…</TooltipPopup>
      </Tooltip>
    );
  }

  if (status === "recording" || status === "starting") {
    const label = status === "starting" ? "Starting microphone" : "Stop dictation";
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <ComposerControl
              size="sm"
              className="h-8 px-2 text-destructive hover:text-destructive sm:h-7"
              onPointerDown={preventPointerFocus}
              onClick={onToggle}
              aria-label={label}
              data-composer-dictation={status}
            />
          }
        >
          <span className="relative flex size-2.5 shrink-0" aria-hidden="true">
            <span
              className={cn(
                "absolute inline-flex size-full rounded-full bg-destructive/50",
                status === "recording" && "motion-safe:animate-ping",
              )}
            />
            <span className="relative inline-flex size-2.5 rounded-full bg-destructive" />
          </span>
          <span className="text-xs tabular-nums">{formatRecordingDuration(elapsedMs)}</span>
        </TooltipTrigger>
        <TooltipPopup>
          {status === "starting"
            ? "Opening the microphone…"
            : `Stop and transcribe${shortcutSuffix}`}
        </TooltipPopup>
      </Tooltip>
    );
  }

  const onClick = () => {
    if (configured) {
      onToggle();
      return;
    }
    toastManager.add({
      type: "info",
      title: "Set up dictation",
      description: "Add a transcription API key under Settings → Chat → Voice input.",
    });
    void navigate({ to: "/settings/chat" });
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-sm"
            className="size-7"
            onPointerDown={preventPointerFocus}
            onClick={onClick}
            disabled={disabled}
            aria-label={configured ? "Dictate" : "Set up dictation"}
            data-composer-dictation="idle"
          />
        }
      >
        <MicIcon />
      </TooltipTrigger>
      <TooltipPopup>{configured ? `Dictate${shortcutSuffix}` : "Set up dictation"}</TooltipPopup>
    </Tooltip>
  );
}
