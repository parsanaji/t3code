import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import {
  buildTranscriptionRequest,
  describeMicrophoneFailure,
  describeTranscriptionFailure,
  DICTATION_MAX_RECORDING_MS,
  DICTATION_MIN_RECORDING_BYTES,
  type DictationFailure,
  parseTranscriptionResponse,
  pickRecordingMimeType,
  transcriptionRequestUrl,
} from "./voiceDictation.logic";

export type VoiceDictationStatus = "idle" | "starting" | "recording" | "transcribing";

export interface VoiceDictationConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  language: string | null;
}

interface UseVoiceDictationInput {
  config: VoiceDictationConfig;
  onTranscript: (text: string) => void;
  onError: (failure: DictationFailure) => void;
}

export interface VoiceDictation {
  status: VoiceDictationStatus;
  /** Milliseconds recorded so far; 0 outside a recording. */
  elapsedMs: number;
  /** Idle starts a recording; a recording stops and transcribes; transcribing is left alone. */
  toggle: () => void;
  start: () => void;
  stop: () => void;
  /** Stop without transcribing. */
  cancel: () => void;
}

const ELAPSED_TICK_MS = 250;

const MISSING_KEY_FAILURE: DictationFailure = {
  title: "Add a transcription API key",
  description: "Dictation needs an API key under Settings → Chat → Voice input.",
};

/**
 * Push-to-talk dictation. One recording at a time: the microphone opens on
 * start, the clip goes to the configured transcription endpoint on stop, and
 * the text comes back through `onTranscript`. Every failure is reported
 * through `onError` and returns the hook to idle; nothing throws.
 */
export function useVoiceDictation(input: UseVoiceDictationInput): VoiceDictation {
  const [status, setStatus] = useState<VoiceDictationStatus>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);

  // Handlers and timers read the latest props without restarting a recording.
  const readConfig = useStableCallback(() => input.config);
  const onTranscript = useStableCallback(input.onTranscript);
  const onError = useStableCallback(input.onError);

  const statusRef = useRef<VoiceDictationStatus>("idle");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeTypeRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // A stop (or cancel) that arrives while the microphone is still opening.
  const pendingStopRef = useRef<"stop" | "cancel" | null>(null);
  const discardRef = useRef(false);
  const unmountedRef = useRef(false);

  const transition = (next: VoiceDictationStatus) => {
    statusRef.current = next;
    if (!unmountedRef.current) setStatus(next);
  };

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const releaseStream = () => {
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    recorderRef.current = null;
  };

  const transcribe = async (audio: Blob) => {
    const config = readConfig();
    if (config.apiKey === null) {
      onError(MISSING_KEY_FAILURE);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    const request = buildTranscriptionRequest(
      { ...config, apiKey: config.apiKey },
      audio,
      mimeTypeRef.current,
    );
    try {
      const response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        onError(
          describeTranscriptionFailure({
            status: response.status,
            body,
            url: transcriptionRequestUrl(config.baseUrl),
            model: config.model,
          }),
        );
        return;
      }
      const payload: unknown = await response.json().catch(() => null);
      const text = parseTranscriptionResponse(payload);
      if (text === null) {
        onError({
          title: "No speech detected",
          description: "The recording came back empty. Try again a little closer to the mic.",
        });
        return;
      }
      if (!unmountedRef.current) onTranscript(text);
    } catch (error) {
      if (controller.signal.aborted) return;
      onError({
        title: "Couldn't reach the transcription endpoint",
        description: `${error instanceof Error ? error.message : "Network error"}. Check the endpoint under Settings → Chat → Voice input and your connection.`,
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const finishRecording = (reason: "stop" | "cancel") => {
    clearTimer();
    releaseStream();
    setElapsedMs(0);
    const chunks = chunksRef.current;
    chunksRef.current = [];
    if (reason === "cancel" || discardRef.current || unmountedRef.current) {
      discardRef.current = false;
      transition("idle");
      return;
    }
    const audio = new Blob(chunks, { type: mimeTypeRef.current ?? chunks[0]?.type ?? "" });
    if (audio.size < DICTATION_MIN_RECORDING_BYTES) {
      transition("idle");
      onError({
        title: "Nothing recorded",
        description: "The recording was too short. Keep recording for at least a second.",
      });
      return;
    }
    transition("transcribing");
    void transcribe(audio).finally(() => {
      if (statusRef.current === "transcribing") transition("idle");
    });
  };

  const stop = () => {
    const current = statusRef.current;
    if (current === "starting") {
      pendingStopRef.current = "stop";
      return;
    }
    if (current !== "recording") return;
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      finishRecording("stop");
      return;
    }
    // `onstop` collects the final chunk, then finishes.
    recorder.stop();
  };

  const cancel = () => {
    const current = statusRef.current;
    if (current === "starting") {
      pendingStopRef.current = "cancel";
      return;
    }
    if (current === "transcribing") {
      abortRef.current?.abort();
      transition("idle");
      return;
    }
    if (current !== "recording") return;
    discardRef.current = true;
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      finishRecording("cancel");
      return;
    }
    recorder.stop();
  };

  const start = () => {
    if (statusRef.current !== "idle") return;
    if (readConfig().apiKey === null) {
      onError(MISSING_KEY_FAILURE);
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      onError({
        title: "Recording isn't available here",
        description: "This window has no microphone access. Use the desktop app.",
      });
      return;
    }
    pendingStopRef.current = null;
    discardRef.current = false;
    transition("starting");
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (error) {
        transition("idle");
        const pending = pendingStopRef.current;
        pendingStopRef.current = null;
        if (pending !== "cancel") onError(describeMicrophoneFailure(error));
        return;
      }
      if (unmountedRef.current || pendingStopRef.current !== null) {
        // Stopped before the microphone opened: nothing worth transcribing.
        pendingStopRef.current = null;
        for (const track of stream.getTracks()) track.stop();
        transition("idle");
        return;
      }
      const mimeType = pickRecordingMimeType((type) => MediaRecorder.isTypeSupported(type));
      let recorder: MediaRecorder;
      try {
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      } catch (error) {
        for (const track of stream.getTracks()) track.stop();
        transition("idle");
        onError(describeMicrophoneFailure(error));
        return;
      }
      streamRef.current = stream;
      recorderRef.current = recorder;
      chunksRef.current = [];
      mimeTypeRef.current = recorder.mimeType || mimeType;
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      });
      recorder.addEventListener("error", () => {
        discardRef.current = true;
        onError({
          title: "Recording failed",
          description: "The microphone stream stopped unexpectedly.",
        });
        if (recorder.state !== "inactive") recorder.stop();
        else finishRecording("cancel");
      });
      recorder.addEventListener("stop", () => {
        finishRecording(discardRef.current ? "cancel" : "stop");
      });
      const startedAt = Date.now();
      setElapsedMs(0);
      clearTimer();
      timerRef.current = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (!unmountedRef.current) setElapsedMs(elapsed);
        if (elapsed >= DICTATION_MAX_RECORDING_MS) stop();
      }, ELAPSED_TICK_MS);
      recorder.start(ELAPSED_TICK_MS);
      transition("recording");
    })();
  };

  const toggle = () => {
    const current = statusRef.current;
    if (current === "idle") start();
    else if (current === "recording" || current === "starting") stop();
  };

  const disposeDictation = useStableCallback(() => {
    unmountedRef.current = true;
    abortRef.current?.abort();
    clearTimer();
    // The stop listener sees the discard flag and finishes without transcribing.
    discardRef.current = true;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    releaseStream();
  });
  // oxlint-disable-next-line t3code/react-effect-budget -- the open microphone and the in-flight upload belong to this hook and must be released exactly when it unmounts
  useEffect(() => {
    unmountedRef.current = false;
    return disposeDictation;
  }, [disposeDictation]);

  return { status, elapsedMs, toggle, start, stop, cancel };
}
