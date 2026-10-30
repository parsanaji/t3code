import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { DEEPGRAM_CLOSE_STREAM_MESSAGE } from "./liveDictation.logic";
import { type LiveDictation, type LiveDictationConfig, useLiveDictation } from "./useLiveDictation";
import type { DictationFailure } from "./voiceDictation.logic";

class FakeTrack {
  stop = vi.fn();
}

class FakeMediaStream {
  tracks = [new FakeTrack()];
  getTracks() {
    return this.tracks;
  }
}

class FakeMediaRecorder extends EventTarget {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = () => true;
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  constructor(
    public stream: FakeMediaStream,
    options?: { mimeType?: string },
  ) {
    super();
    this.mimeType = options?.mimeType ?? "";
    FakeMediaRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.emit(new Blob(["tail"]));
    this.dispatchEvent(new Event("stop"));
  }
  emit(data: Blob) {
    this.dispatchEvent(Object.assign(new Event("dataavailable"), { data }));
  }
}

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  sent: unknown[] = [];
  closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];
  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
    super();
    FakeWebSocket.instances.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.readyState = FakeWebSocket.CLOSING;
    // A real socket fires `close` later; a microtask keeps the ordering honest.
    queueMicrotask(() => this.closed(1000, ""));
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  message(frame: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  closed(code: number, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

const results = (transcript: string, isFinal: boolean) => ({
  type: "Results",
  is_final: isFinal,
  speech_final: isFinal,
  channel: { alternatives: [{ transcript }] },
});

const configuredLive: LiveDictationConfig = {
  apiKey: "dg_test",
  url: "wss://api.deepgram.com/v1/listen",
  model: "nova-3",
  language: "en",
};

/** Fake timers, recorder, socket and microphone for one test; `using` restores them all. */
function fakeAudioBrowser() {
  const stack = new DisposableStack();
  stack.use(fakeTimers());
  stack.use(stubGlobal("MediaRecorder", FakeMediaRecorder));
  stack.use(stubGlobal("WebSocket", FakeWebSocket));
  FakeMediaRecorder.instances = [];
  FakeWebSocket.instances = [];
  const getUserMedia = vi.fn(async () => new FakeMediaStream());
  // Chromium exposes mediaDevices through the prototype, so an own property shadows it.
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  stack.defer(() => Reflect.deleteProperty(navigator, "mediaDevices"));
  return { getUserMedia, [Symbol.dispose]: () => stack.dispose() };
}

function Host(props: {
  config: LiveDictationConfig;
  onTranscript: (text: string) => void;
  onInterim: (text: string) => void;
  onError: (failure: DictationFailure) => void;
  onResult: (dictation: LiveDictation) => void;
}) {
  props.onResult(useLiveDictation(props));
  return null;
}

async function mountDictation(config: LiveDictationConfig = configuredLive) {
  const onTranscript = vi.fn<(text: string) => void>();
  const onInterim = vi.fn<(text: string) => void>();
  const onError = vi.fn<(failure: DictationFailure) => void>();
  let latest: LiveDictation | undefined;
  const screen = await render(
    <Host
      config={config}
      onTranscript={onTranscript}
      onInterim={onInterim}
      onError={onError}
      onResult={(next) => (latest = next)}
    />,
    { router: false },
  );
  return {
    ...screen,
    onTranscript,
    onInterim,
    onError,
    get latest() {
      return latest!;
    },
  };
}

async function startAndOpen(screen: { latest: LiveDictation }) {
  await act(() => screen.latest.start());
  const socket = FakeWebSocket.instances[0]!;
  await act(() => socket.open());
  return { socket, recorder: FakeMediaRecorder.instances[0]! };
}

describe("useLiveDictation", () => {
  it("connects with the key as the token subprotocol and records once the socket opens", async () => {
    using browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    expect(screen.latest.status).toBe("idle");
    await act(() => screen.latest.start());
    expect(screen.latest.status).toBe("starting");
    expect(browser.getUserMedia).toHaveBeenCalledTimes(1);
    const socket = FakeWebSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.get("model")).toBe("nova-3");
    expect(socket.protocols).toEqual(["token", "dg_test"]);
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    await act(() => socket.open());
    expect(screen.latest.status).toBe("recording");
    expect(FakeMediaRecorder.instances[0]!.state).toBe("recording");
  });

  it("streams every recorder chunk to the socket as a binary frame", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket, recorder } = await startAndOpen(screen);
    const chunk = new Blob(["opus"]);
    await act(() => recorder.emit(chunk));
    expect(socket.sent).toEqual([chunk]);
  });

  it("reports interim words, then commits the final before clearing the interim", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket } = await startAndOpen(screen);
    await act(() => socket.message(results("hel", false)));
    expect(screen.onInterim).toHaveBeenCalledWith("hel");
    expect(screen.onTranscript).not.toHaveBeenCalled();
    await act(() => socket.message(results("Hello world.", true)));
    expect(screen.onTranscript).toHaveBeenCalledWith("Hello world.");
    expect(screen.onInterim).toHaveBeenLastCalledWith("");
    expect(screen.onTranscript.mock.invocationCallOrder[0]).toBeLessThan(
      screen.onInterim.mock.invocationCallOrder.at(-1)!,
    );
    expect(screen.latest.status).toBe("recording");
  });

  it("reports an interim only when it changes", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket } = await startAndOpen(screen);
    await act(() => socket.message(results("hel", false)));
    await act(() => socket.message(results("hel", false)));
    await act(() => socket.message(results("hello", false)));
    expect(screen.onInterim.mock.calls).toEqual([["hel"], ["hello"]]);
  });

  it("reports an interim only when it changes", async () => {
    await mount();
    const { socket } = await startAndOpen();
    await act(() => socket.message(results("hel", false)));
    await act(() => socket.message(results("hel", false)));
    await act(() => socket.message(results("hello", false)));
    expect(onInterim.mock.calls).toEqual([["hel"], ["hello"]]);
  });

  it("stop sends CloseStream, frees the mic, accepts the flushed final, then goes idle", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket, recorder } = await startAndOpen(screen);
    const stream = recorder.stream;
    await act(() => screen.latest.stop());
    expect(recorder.state).toBe("inactive");
    expect(socket.sent.at(-1)).toBe(DEEPGRAM_CLOSE_STREAM_MESSAGE);
    expect(stream.tracks[0]!.stop).toHaveBeenCalled();
    expect(screen.latest.status).toBe("transcribing");
    await act(() => socket.message(results("Last words.", true)));
    expect(screen.onTranscript).toHaveBeenCalledWith("Last words.");
    await act(() => socket.closed(1000));
    expect(screen.latest.status).toBe("idle");
    expect(screen.onError).not.toHaveBeenCalled();
  });

  it("commits the leftover interim words when the flush never arrives", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket } = await startAndOpen(screen);
    await act(() => socket.message(results("almost done", false)));
    await act(() => screen.latest.stop());
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.onTranscript).toHaveBeenCalledWith("almost done");
    expect(screen.onInterim).toHaveBeenLastCalledWith("");
    expect(socket.closeCalls).toHaveLength(1);
    expect(screen.latest.status).toBe("idle");
  });

  it("reports a refused connection and releases the microphone", async () => {
    using browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    await act(() => screen.latest.start());
    const socket = FakeWebSocket.instances[0]!;
    await act(() => socket.closed(1006));
    expect(screen.onError).toHaveBeenCalledTimes(1);
    expect(screen.onError.mock.calls[0]![0].title).toBe("Couldn't connect to Deepgram");
    expect(screen.latest.status).toBe("idle");
    const stream = await browser.getUserMedia.mock.results[0]!.value;
    expect(stream.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("surfaces a Deepgram error frame and stops", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket } = await startAndOpen(screen);
    await act(() =>
      socket.message({ type: "Error", description: "Bad audio", message: "DATA-0000" }),
    );
    expect(screen.onError.mock.calls[0]![0]).toEqual({
      title: "Live transcription error",
      description: "Bad audio (DATA-0000)",
    });
    expect(socket.closeCalls).toHaveLength(1);
    await act(async () => {});
    expect(screen.latest.status).toBe("idle");
  });

  it("cancel discards interim words without committing them", async () => {
    using _browser = fakeAudioBrowser();
    await using screen = await mountDictation();
    const { socket, recorder } = await startAndOpen(screen);
    await act(() => socket.message(results("never mind", false)));
    await act(() => screen.latest.cancel());
    expect(recorder.state).toBe("inactive");
    expect(socket.closeCalls).toHaveLength(1);
    expect(screen.onTranscript).not.toHaveBeenCalled();
    expect(screen.onInterim).toHaveBeenLastCalledWith("");
    await act(async () => {});
    expect(screen.latest.status).toBe("idle");
  });

  it("asks for a Deepgram key before touching the microphone", async () => {
    using browser = fakeAudioBrowser();
    await using screen = await mountDictation({ ...configuredLive, apiKey: null });
    await act(() => screen.latest.start());
    expect(browser.getUserMedia).not.toHaveBeenCalled();
    expect(screen.onError.mock.calls[0]![0].title).toBe("Add a Deepgram API key");
    expect(screen.latest.status).toBe("idle");
  });
});
