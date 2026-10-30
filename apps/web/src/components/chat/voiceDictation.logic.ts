/**
 * Pure helpers behind voice dictation: what to record, how to ask an
 * OpenAI-compatible `/audio/transcriptions` endpoint for text, and how to
 * explain a failure. The hook (`useVoiceDictation`) owns the browser APIs.
 */

/** Recording stops by itself after this long; a prompt is never an hour of audio. */
export const DICTATION_MAX_RECORDING_MS = 5 * 60_000;

/**
 * A clip smaller than this is the container header alone (the recorder emits
 * one even when stop follows start within a frame), so nothing is sent.
 */
export const DICTATION_MIN_RECORDING_BYTES = 2_000;

const PREFERRED_RECORDING_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

/** The first container the recorder supports, or null to let it choose. */
export function pickRecordingMimeType(isTypeSupported: (type: string) => boolean): string | null {
  for (const type of PREFERRED_RECORDING_MIME_TYPES) {
    if (isTypeSupported(type)) return type;
  }
  return null;
}

/** The upload's file name; transcription services sniff the extension. */
export function recordingFileName(mimeType: string | null): string {
  const container = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (container === "audio/mp4" || container === "audio/m4a") return "dictation.m4a";
  if (container === "audio/ogg") return "dictation.ogg";
  if (container === "audio/wav" || container === "audio/x-wav") return "dictation.wav";
  if (container === "audio/mpeg") return "dictation.mp3";
  return "dictation.webm";
}

export interface TranscriptionEndpointConfig {
  apiKey: string;
  /** API root such as `https://api.groq.com/openai/v1`, or the full transcriptions URL. */
  baseUrl: string;
  model: string;
  /** ISO 639-1 code; null lets the model detect the language. */
  language: string | null;
}

const TRANSCRIPTIONS_PATH = "/audio/transcriptions";

/** `{base}/audio/transcriptions`, accepting a base that already names the path. */
export function transcriptionRequestUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(TRANSCRIPTIONS_PATH)) return trimmed;
  return `${trimmed}${TRANSCRIPTIONS_PATH}`;
}

export interface TranscriptionRequest {
  url: string;
  headers: Record<string, string>;
  body: FormData;
}

/** The multipart request every OpenAI-compatible transcription API accepts. */
export function buildTranscriptionRequest(
  config: TranscriptionEndpointConfig,
  audio: Blob,
  mimeType: string | null,
): TranscriptionRequest {
  const body = new FormData();
  body.append("file", audio, recordingFileName(mimeType ?? audio.type));
  body.append("model", config.model.trim());
  body.append("response_format", "json");
  body.append("temperature", "0");
  const language = config.language?.trim();
  if (language) body.append("language", language);
  return {
    url: transcriptionRequestUrl(config.baseUrl),
    headers: { Authorization: `Bearer ${config.apiKey.trim()}` },
    body,
  };
}

/** Collapse the model's whitespace to single spaces; an empty result is null. */
export function normalizeTranscript(text: string): string | null {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

/** The `text` field of a transcription response, normalized; null when absent or blank. */
export function parseTranscriptionResponse(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const text = (payload as { text?: unknown }).text;
  if (typeof text !== "string") return null;
  return normalizeTranscript(text);
}

export interface DictationFailure {
  title: string;
  description: string;
}

const SETTINGS_HINT = "Check Settings → Chat → Voice input.";

function excerpt(body: string): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return "";
  return compact.length > 200 ? `${compact.slice(0, 200)}…` : compact;
}

/** A readable reason for a non-2xx transcription response. */
export function describeTranscriptionFailure(input: {
  status: number;
  body: string;
  url: string;
  model: string;
}): DictationFailure {
  const { status } = input;
  if (status === 401 || status === 403) {
    return {
      title: "Transcription API key rejected",
      description: `The endpoint refused the key (HTTP ${status}). ${SETTINGS_HINT}`,
    };
  }
  if (status === 404) {
    return {
      title: "Transcription endpoint not found",
      description: `Nothing answered at ${input.url} for model "${input.model}" (HTTP 404). ${SETTINGS_HINT}`,
    };
  }
  if (status === 413) {
    return {
      title: "Recording too large",
      description: "The endpoint rejected the clip for its size. Dictate in shorter takes.",
    };
  }
  if (status === 429) {
    return {
      title: "Transcription rate limited",
      description:
        "The provider is rate limiting this key (HTTP 429). Wait a moment and try again.",
    };
  }
  const detail = excerpt(input.body);
  if (status >= 500) {
    return {
      title: "Transcription service error",
      description: `The provider failed (HTTP ${status}).${detail ? ` ${detail}` : ""}`,
    };
  }
  return {
    title: "Transcription failed",
    description: `HTTP ${status}${detail ? `: ${detail}` : ""}. ${SETTINGS_HINT}`,
  };
}

/** A readable reason the microphone could not be opened. */
export function describeMicrophoneFailure(error: unknown): DictationFailure {
  const name =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name: unknown }).name)
      : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return {
      title: "Microphone access denied",
      description:
        "Allow T3 Code to use the microphone in System Settings → Privacy & Security → Microphone, then try again.",
    };
  }
  if (
    name === "NotFoundError" ||
    name === "OverconstrainedError" ||
    name === "DevicesNotFoundError"
  ) {
    return {
      title: "No microphone found",
      description: "Connect or select a microphone in System Settings → Sound → Input.",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return {
      title: "Microphone is busy",
      description: "Another app is using the microphone. Close it or pick another input.",
    };
  }
  const message = error instanceof Error ? error.message : "";
  return {
    title: "Couldn't start recording",
    description: message || "The microphone could not be opened.",
  };
}

/** "0:07", "1:05": whole seconds, minutes unbounded. */
export function formatRecordingDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}
