/**
 * Pure helpers behind live dictation: how to open a Deepgram streaming
 * session from the renderer, how to read its frames, and how to turn them
 * into text for the composer. The hook (`useLiveDictation`) owns the
 * microphone and the WebSocket.
 */

import type { DictationFailure } from "./voiceDictation.logic";
import { normalizeTranscript } from "./voiceDictation.logic";

/** After `CloseStream`, Deepgram flushes the last final then closes; give up after this. */
export const LIVE_DICTATION_FLUSH_TIMEOUT_MS = 3_000;

/** The frame Deepgram expects when the recording stops. */
export const DEEPGRAM_CLOSE_STREAM_MESSAGE = JSON.stringify({ type: "CloseStream" });

export interface DeepgramEndpointConfig {
  /** The listen endpoint, with or without query parameters. */
  url: string;
  model: string;
  /** BCP-47 code; null lets Deepgram detect the language. */
  language: string | null;
}

/**
 * The listen URL with the streaming parameters: interim results so words show
 * while speaking, smart formatting and punctuation so finals read like prose,
 * and a short endpointing window so finals arrive at every pause.
 */
export function buildDeepgramUrl(config: DeepgramEndpointConfig): string {
  const url = new URL(config.url.trim());
  url.searchParams.set("model", config.model.trim());
  url.searchParams.set("interim_results", "true");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("punctuate", "true");
  const language = config.language?.trim();
  if (language) url.searchParams.set("language", language);
  else url.searchParams.delete("language");
  url.searchParams.set("endpointing", "300");
  return url.toString();
}

/** A browser WebSocket cannot send headers; Deepgram reads the key from the subprotocol pair. */
export function deepgramProtocols(apiKey: string): [string, string] {
  return ["token", apiKey.trim()];
}

export type DeepgramMessage =
  | { kind: "results"; transcript: string; isFinal: boolean; speechFinal: boolean }
  | { kind: "error"; message: string }
  | { kind: "ignored" };

/** One text frame from the socket; anything that is not a transcript or an error is ignored. */
export function parseDeepgramMessage(raw: string): DeepgramMessage {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { kind: "ignored" };
  }
  if (typeof payload !== "object" || payload === null) return { kind: "ignored" };
  const frame = payload as {
    type?: unknown;
    is_final?: unknown;
    speech_final?: unknown;
    channel?: { alternatives?: Array<{ transcript?: unknown }> };
    description?: unknown;
    message?: unknown;
  };
  if (frame.type === "Results") {
    const transcript = frame.channel?.alternatives?.[0]?.transcript;
    return {
      kind: "results",
      transcript: typeof transcript === "string" ? transcript : "",
      isFinal: frame.is_final === true,
      speechFinal: frame.speech_final === true,
    };
  }
  if (frame.type === "Error") {
    const description = typeof frame.description === "string" ? frame.description : "";
    const message = typeof frame.message === "string" ? frame.message : "";
    const combined =
      description && message ? `${description} (${message})` : description || message;
    return { kind: "error", message: combined || "Deepgram reported an error." };
  }
  return { kind: "ignored" };
}

export interface LiveTranscriptStep {
  /** The words of the segment still being recognized; shown, never inserted. */
  interim: string;
  /** Text to insert into the composer now, or null when nothing is final yet. */
  commit: string | null;
}

/**
 * Fold one results frame into the live transcript. Deepgram sends each
 * segment several times while it is being recognized and once more with
 * `is_final`; only that last version goes into the editor.
 */
export function reduceLiveTranscript(
  interim: string,
  result: { transcript: string; isFinal: boolean },
): LiveTranscriptStep {
  const text = normalizeTranscript(result.transcript);
  if (result.isFinal) return { interim: "", commit: text };
  // Deepgram occasionally sends an empty interim mid-segment; keep showing the last words.
  return { interim: text ?? interim, commit: null };
}

/** The text a live session currently holds in the prompt: its position and exact content. */
export interface LiveSpan {
  start: number;
  end: number;
  /** What was inserted, leading boundary space included; checked before every replace. */
  text: string;
}

export interface LiveSpanUpdate {
  start: number;
  end: number;
  /** The prompt must still hold this at the range, or the replace is refused. */
  expectedText: string | undefined;
  replacement: string;
  /** The span after the replace; null once nothing live remains in the prompt. */
  span: LiveSpan | null;
}

/**
 * Where the next interim or final lands in the prompt. The span is replaced in
 * place while the prompt still holds it; after the user edited around it, the
 * words re-anchor at the end. A commit appends a trailing space and clears the
 * span. Null means nothing to do.
 */
export function planLiveSpanUpdate(
  prompt: string,
  span: LiveSpan | null,
  next: string,
  kind: "interim" | "commit",
): LiveSpanUpdate | null {
  const anchored = span !== null && prompt.slice(span.start, span.end) === span.text;
  if (!anchored && next.length === 0) return null;
  const start = anchored ? span.start : prompt.length;
  const end = anchored ? span.end : prompt.length;
  const leading = start > 0 && !/\s/.test(prompt[start - 1] ?? "") ? " " : "";
  if (next.length === 0) {
    return {
      start,
      end,
      expectedText: anchored ? span.text : undefined,
      replacement: "",
      span: null,
    };
  }
  const replacement = kind === "commit" ? `${leading}${next} ` : `${leading}${next}`;
  return {
    start,
    end,
    expectedText: anchored ? span.text : undefined,
    replacement,
    span: kind === "commit" ? null : { start, end: start + replacement.length, text: replacement },
  };
}

const SETTINGS_HINT = "Check Settings → Chat → Voice input.";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function excerpt(reason: string): string {
  const compact = reason.replace(/\s+/g, " ").trim();
  return compact.length > 200 ? `${compact.slice(0, 200)}…` : compact;
}

/** A readable reason the streaming socket closed without the recording asking it to. */
export function describeLiveFailure(input: {
  /** Whether the socket ever reached the open state. */
  connected: boolean;
  code: number;
  reason: string;
  url: string;
}): DictationFailure {
  const reason = excerpt(input.reason);
  if (!input.connected) {
    return {
      title: "Couldn't connect to Deepgram",
      description: `The connection to ${hostOf(input.url)} was refused (code ${input.code}). The API key may be wrong or the endpoint unreachable. ${SETTINGS_HINT}`,
    };
  }
  if (input.code === 1008) {
    return {
      title: "Deepgram rejected the audio",
      description: `${reason || "The stream was closed for a policy violation (code 1008)."} ${SETTINGS_HINT}`,
    };
  }
  if (input.code === 1011) {
    return {
      title: "Deepgram service error",
      description: `The provider closed the stream (code 1011${reason ? `: ${reason}` : ""}). Try again in a moment.`,
    };
  }
  return {
    title: "Live transcription disconnected",
    description: `The stream closed unexpectedly (code ${input.code}${reason ? `: ${reason}` : ""}). Try again.`,
  };
}
