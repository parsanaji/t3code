import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildDeepgramUrl,
  DEEPGRAM_CLOSE_STREAM_MESSAGE,
  deepgramProtocols,
  describeLiveFailure,
  LIVE_DICTATION_FLUSH_TIMEOUT_MS,
  parseDeepgramMessage,
  reduceLiveTranscript,
} from "./liveDictation.logic";
import type { VoiceDictationStatus } from "./useVoiceDictation";
import {
  describeMicrophoneFailure,
  DICTATION_MAX_RECORDING_MS,
  type DictationFailure,
  pickRecordingMimeType,
} from "./voiceDictation.logic";

export interface LiveDictationConfig {
  apiKey: string | null;
  /** The Deepgram listen endpoint; query parameters are added per session. */
  url: string;
  model: string;
  language: string | null;
}

interface UseLiveDictationInput {
  config: LiveDictationConfig;
  /** Called with each final segment, ready to insert into the composer. */
  onTranscript: (text: string) => void;
  onError: (failure: DictationFailure) => void;
}

export interface LiveDictation {
  status: VoiceDictationStatus;
  /** Milliseconds recorded so far; 0 outside a recording. */
  elapsedMs: number;
  /** The segment still being recognized; shown next to the mic, never inserted. */
  interimText: string;
  /** Idle starts a session; a recording stops it; the flush after stop is left alone. */
  toggle: () => void;
  start: () => void;
  stop: () => void;
  /** Stop and drop everything not yet committed. */
  cancel: () => void;
}

const CHUNK_MS = 250;

const MISSING_KEY_FAILURE: DictationFailure = {
  title: "Add a Deepgram API key",
  description: "Live dictation needs a Deepgram API key under Settings → Chat → Voice input.",
};

interface LiveSession {
  stream: MediaStream;
  socket: WebSocket;
  url: string;
  recorder: MediaRecorder | null;
  /** True once the socket reached the open state. */
  connected: boolean;
  /** Set when this side asked the socket to close; the close event is then expected. */
  closing: boolean;
  /** Set by cancel and by errors: whatever is still uncommitted is dropped. */
  discard: boolean;
  /** A stop or cancel that arrived while the microphone or socket was still opening. */
  pending: "stop" | "cancel" | null;
  interim: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  elapsedTimer: ReturnType<typeof setInterval> | null;
}

/**
 * Live dictation: the microphone streams to Deepgram over a WebSocket while
 * the user talks. Final segments come back through `onTranscript` every few
 * seconds; the words still being recognized are exposed as `interimText`.
 * Stop sends CloseStream and waits briefly for the last final. Every failure
 * is reported through `onError` and returns the hook to idle; nothing throws.
 */
export function useLiveDictation(input: UseLiveDictationInput): LiveDictation {
  const [status, setStatus] = useState<VoiceDictationStatus>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [interimText, setInterimText] = useState("");

  // Handlers read the latest props without re-subscribing the shortcut or
  // restarting a session when settings re-render the composer.
  const configRef = useRef(input.config);
  const onTranscriptRef = useRef(input.onTranscript);
  const onErrorRef = useRef(input.onError);
  useEffect(() => {
    configRef.current = input.config;
    onTranscriptRef.current = input.onTranscript;
    onErrorRef.current = input.onError;
  });

  const statusRef = useRef<VoiceDictationStatus>("idle");
  const sessionRef = useRef<LiveSession | null>(null);
  const unmountedRef = useRef(false);

  const transition = useCallback((next: VoiceDictationStatus) => {
    statusRef.current = next;
    if (!unmountedRef.current) setStatus(next);
  }, []);

  const setInterim = useCallback((session: LiveSession, interim: string) => {
    session.interim = interim;
    if (!unmountedRef.current) setInterimText(interim);
  }, []);

  const releaseMicrophone = useCallback((session: LiveSession) => {
    if (session.elapsedTimer !== null) {
      clearInterval(session.elapsedTimer);
      session.elapsedTimer = null;
    }
    const recorder = session.recorder;
    session.recorder = null;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    for (const track of session.stream.getTracks()) track.stop();
    if (!unmountedRef.current) setElapsedMs(0);
  }, []);

  /** The session is over: nothing more is sent, received, or shown. */
  const finishSession = useCallback(
    (session: LiveSession) => {
      if (sessionRef.current !== session) return;
      sessionRef.current = null;
      if (session.flushTimer !== null) {
        clearTimeout(session.flushTimer);
        session.flushTimer = null;
      }
      releaseMicrophone(session);
      if (!session.discard && session.interim.length > 0) {
        // Deepgram never flushed the last segment; the interim words beat losing them.
        const leftover = session.interim;
        session.interim = "";
        if (!unmountedRef.current) onTranscriptRef.current(leftover);
      }
      setInterim(session, "");
      if (
        session.socket.readyState === WebSocket.CONNECTING ||
        session.socket.readyState === WebSocket.OPEN
      ) {
        session.closing = true;
        session.socket.close();
      }
      transition("idle");
    },
    [releaseMicrophone, setInterim, transition],
  );

  const abortSession = useCallback(
    (session: LiveSession, failure: DictationFailure | null) => {
      session.discard = true;
      finishSession(session);
      if (failure && !unmountedRef.current) onErrorRef.current(failure);
    },
    [finishSession],
  );

  /** Stop recording and ask Deepgram for the last final; the close event ends the session. */
  const flushSession = useCallback(
    (session: LiveSession) => {
      releaseMicrophone(session);
      if (session.socket.readyState !== WebSocket.OPEN) {
        finishSession(session);
        return;
      }
      transition("transcribing");
      session.socket.send(DEEPGRAM_CLOSE_STREAM_MESSAGE);
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        finishSession(session);
      }, LIVE_DICTATION_FLUSH_TIMEOUT_MS);
    },
    [finishSession, releaseMicrophone, transition],
  );

  const stop = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (statusRef.current === "starting") {
      session.pending = session.pending ?? "stop";
      return;
    }
    if (statusRef.current !== "recording") return;
    flushSession(session);
  }, [flushSession]);

  const cancel = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (statusRef.current === "starting") {
      session.pending = "cancel";
      return;
    }
    abortSession(session, null);
  }, [abortSession]);

  const beginRecording = useCallback(
    (session: LiveSession) => {
      const mimeType = pickRecordingMimeType((type) => MediaRecorder.isTypeSupported(type));
      let recorder: MediaRecorder;
      try {
        recorder =
          mimeType === null
            ? new MediaRecorder(session.stream)
            : new MediaRecorder(session.stream, { mimeType });
      } catch (error) {
        abortSession(session, describeMicrophoneFailure(error));
        return;
      }
      session.recorder = recorder;
      recorder.addEventListener("dataavailable", (event) => {
        const data = (event as BlobEvent).data;
        if (data.size > 0 && session.socket.readyState === WebSocket.OPEN) {
          session.socket.send(data);
        }
      });
      recorder.addEventListener("error", () => {
        abortSession(session, {
          title: "Recording failed",
          description: "The microphone stream stopped unexpectedly.",
        });
      });
      const startedAt = Date.now();
      if (!unmountedRef.current) setElapsedMs(0);
      session.elapsedTimer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (!unmountedRef.current) setElapsedMs(elapsed);
        if (elapsed >= DICTATION_MAX_RECORDING_MS) stop();
      }, CHUNK_MS);
      recorder.start(CHUNK_MS);
      transition("recording");
    },
    [abortSession, stop, transition],
  );

  const handleSocketMessage = useCallback(
    (session: LiveSession, raw: unknown) => {
      if (typeof raw !== "string") return;
      const message = parseDeepgramMessage(raw);
      if (message.kind === "ignored") return;
      if (message.kind === "error") {
        abortSession(session, { title: "Live transcription error", description: message.message });
        return;
      }
      const step = reduceLiveTranscript(session.interim, message);
      setInterim(session, step.interim);
      if (step.commit !== null && !unmountedRef.current) onTranscriptRef.current(step.commit);
    },
    [abortSession, setInterim],
  );

  const handleSocketClose = useCallback(
    (session: LiveSession, code: number, reason: string) => {
      if (sessionRef.current !== session) return;
      if (session.closing || code === 1000) {
        finishSession(session);
        return;
      }
      abortSession(
        session,
        describeLiveFailure({ connected: session.connected, code, reason, url: session.url }),
      );
    },
    [abortSession, finishSession],
  );

  const start = useCallback(() => {
    if (statusRef.current !== "idle" || sessionRef.current !== null) return;
    const config = configRef.current;
    if (config.apiKey === null) {
      onErrorRef.current(MISSING_KEY_FAILURE);
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined" ||
      typeof WebSocket === "undefined"
    ) {
      onErrorRef.current({
        title: "Recording isn't available here",
        description: "This window has no microphone access. Use the desktop app.",
      });
      return;
    }
    const apiKey = config.apiKey;
    let url: string;
    try {
      url = buildDeepgramUrl(config);
    } catch {
      onErrorRef.current({
        title: "Deepgram endpoint is not a valid URL",
        description: `"${config.url}" could not be parsed. Check Settings → Chat → Voice input.`,
      });
      return;
    }
    transition("starting");
    const placeholder: LiveSession = {
      stream: null as unknown as MediaStream,
      socket: null as unknown as WebSocket,
      url,
      recorder: null,
      connected: false,
      closing: false,
      discard: false,
      pending: null,
      interim: "",
      flushTimer: null,
      elapsedTimer: null,
    };
    sessionRef.current = placeholder;
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (error) {
        if (sessionRef.current === placeholder) sessionRef.current = null;
        transition("idle");
        if (placeholder.pending !== "cancel") onErrorRef.current(describeMicrophoneFailure(error));
        return;
      }
      const session = placeholder;
      session.stream = stream;
      if (unmountedRef.current || sessionRef.current !== session || session.pending !== null) {
        // Stopped before the microphone opened: nothing worth transcribing.
        session.discard = true;
        for (const track of stream.getTracks()) track.stop();
        if (sessionRef.current === session) sessionRef.current = null;
        transition("idle");
        return;
      }
      let socket: WebSocket;
      try {
        socket = new WebSocket(url, deepgramProtocols(apiKey));
      } catch (error) {
        session.discard = true;
        for (const track of stream.getTracks()) track.stop();
        sessionRef.current = null;
        transition("idle");
        onErrorRef.current({
          title: "Couldn't connect to Deepgram",
          description: `${error instanceof Error ? error.message : "The connection failed."} Check Settings → Chat → Voice input.`,
        });
        return;
      }
      session.socket = socket;
      socket.addEventListener("open", () => {
        if (sessionRef.current !== session) return;
        session.connected = true;
        if (session.pending !== null) {
          // Stopped while connecting: nothing was ever sent, so just close.
          abortSession(session, null);
          return;
        }
        beginRecording(session);
      });
      socket.addEventListener("message", (event) => {
        if (sessionRef.current !== session) return;
        handleSocketMessage(session, (event as MessageEvent).data);
      });
      socket.addEventListener("close", (event) => {
        const { code, reason } = event as CloseEvent;
        handleSocketClose(session, code, reason);
      });
    })();
  }, [abortSession, beginRecording, handleSocketClose, handleSocketMessage, transition]);

  const toggle = useCallback(() => {
    const current = statusRef.current;
    if (current === "idle") start();
    else if (current === "recording" || current === "starting") stop();
  }, [start, stop]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const session = sessionRef.current;
      if (session) abortSession(session, null);
    };
  }, [abortSession]);

  return { status, elapsedMs, interimText, toggle, start, stop, cancel };
}
