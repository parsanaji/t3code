import { describe, expect, it } from "vite-plus/test";

import {
  buildDeepgramUrl,
  deepgramProtocols,
  describeLiveFailure,
  LIVE_DICTATION_FLUSH_TIMEOUT_MS,
  parseDeepgramMessage,
  planLiveSpanUpdate,
  reduceLiveTranscript,
} from "./liveDictation.logic";

describe("buildDeepgramUrl", () => {
  it("adds the streaming parameters to the listen endpoint", () => {
    const url = new URL(
      buildDeepgramUrl({
        url: "wss://api.deepgram.com/v1/listen",
        model: "nova-3",
        language: "en",
      }),
    );
    expect(url.origin).toBe("wss://api.deepgram.com");
    expect(url.pathname).toBe("/v1/listen");
    expect(url.searchParams.get("model")).toBe("nova-3");
    expect(url.searchParams.get("interim_results")).toBe("true");
    expect(url.searchParams.get("smart_format")).toBe("true");
    expect(url.searchParams.get("punctuate")).toBe("true");
    expect(url.searchParams.get("language")).toBe("en");
    expect(url.searchParams.get("endpointing")).toBe("300");
  });

  it("omits language for auto-detect and trims the model", () => {
    const url = new URL(
      buildDeepgramUrl({
        url: " ws://127.0.0.1:8091/v1/listen ",
        model: " nova-2 ",
        language: null,
      }),
    );
    expect(url.host).toBe("127.0.0.1:8091");
    expect(url.searchParams.get("model")).toBe("nova-2");
    expect(url.searchParams.has("language")).toBe(false);
  });

  it("keeps query parameters already on the configured endpoint", () => {
    const url = new URL(
      buildDeepgramUrl({
        url: "wss://api.deepgram.com/v1/listen?keyterm=T3+Code",
        model: "nova-3",
        language: "en",
      }),
    );
    expect(url.searchParams.get("keyterm")).toBe("T3 Code");
    expect(url.searchParams.get("model")).toBe("nova-3");
  });
});

describe("deepgramProtocols", () => {
  it("authenticates through the token subprotocol pair", () => {
    expect(deepgramProtocols(" dg_secret ")).toEqual(["token", "dg_secret"]);
  });
});

describe("parseDeepgramMessage", () => {
  it("reads a results frame", () => {
    const message = parseDeepgramMessage(
      JSON.stringify({
        type: "Results",
        is_final: true,
        speech_final: false,
        channel: { alternatives: [{ transcript: "hello world", confidence: 0.98 }] },
      }),
    );
    expect(message).toEqual({
      kind: "results",
      transcript: "hello world",
      isFinal: true,
      speechFinal: false,
    });
  });

  it("treats a missing alternative as an empty transcript", () => {
    expect(
      parseDeepgramMessage(JSON.stringify({ type: "Results", is_final: false, channel: {} })),
    ).toEqual({ kind: "results", transcript: "", isFinal: false, speechFinal: false });
  });

  it("reads an error frame", () => {
    expect(
      parseDeepgramMessage(
        JSON.stringify({ type: "Error", description: "Bad request", message: "DATA-0000" }),
      ),
    ).toEqual({ kind: "error", message: "Bad request (DATA-0000)" });
  });

  it("ignores metadata, unknown frames and malformed JSON", () => {
    expect(parseDeepgramMessage(JSON.stringify({ type: "Metadata" }))).toEqual({ kind: "ignored" });
    expect(parseDeepgramMessage(JSON.stringify({ type: "UtteranceEnd" }))).toEqual({
      kind: "ignored",
    });
    expect(parseDeepgramMessage("not json")).toEqual({ kind: "ignored" });
    expect(parseDeepgramMessage("42")).toEqual({ kind: "ignored" });
  });
});

describe("reduceLiveTranscript", () => {
  it("shows interim words without committing them", () => {
    expect(reduceLiveTranscript("", { transcript: "hel", isFinal: false })).toEqual({
      interim: "hel",
      commit: null,
    });
    expect(reduceLiveTranscript("hel", { transcript: "hello wor", isFinal: false })).toEqual({
      interim: "hello wor",
      commit: null,
    });
  });

  it("commits the final version of the segment and clears the interim", () => {
    expect(
      reduceLiveTranscript("hello wor", { transcript: "  Hello   world. ", isFinal: true }),
    ).toEqual({ interim: "", commit: "Hello world." });
  });

  it("commits nothing for a silent final segment", () => {
    expect(reduceLiveTranscript("hm", { transcript: "", isFinal: true })).toEqual({
      interim: "",
      commit: null,
    });
  });

  it("keeps the last interim words when an empty interim frame arrives", () => {
    expect(reduceLiveTranscript("hello", { transcript: "", isFinal: false })).toEqual({
      interim: "hello",
      commit: null,
    });
  });
});

describe("describeLiveFailure", () => {
  it("blames the key or endpoint when the socket never opened", () => {
    const failure = describeLiveFailure({
      connected: false,
      code: 1006,
      reason: "",
      url: "wss://api.deepgram.com/v1/listen?model=nova-3",
    });
    expect(failure.title).toBe("Couldn't connect to Deepgram");
    expect(failure.description).toContain("api.deepgram.com");
    expect(failure.description).toContain("Settings → Chat → Voice input");
  });

  it("explains a 1008 policy close with the server's reason", () => {
    const failure = describeLiveFailure({
      connected: true,
      code: 1008,
      reason: "DATA-0000: audio not recognized",
      url: "wss://api.deepgram.com/v1/listen",
    });
    expect(failure.title).toBe("Deepgram rejected the audio");
    expect(failure.description).toContain("DATA-0000");
  });

  it("reports a 1011 close as a service error", () => {
    const failure = describeLiveFailure({
      connected: true,
      code: 1011,
      reason: "NET-0001",
      url: "wss://api.deepgram.com/v1/listen",
    });
    expect(failure.title).toBe("Deepgram service error");
    expect(failure.description).toContain("1011");
  });

  it("reports any other abnormal close with its code", () => {
    const failure = describeLiveFailure({
      connected: true,
      code: 1006,
      reason: "",
      url: "wss://api.deepgram.com/v1/listen",
    });
    expect(failure.title).toBe("Live transcription disconnected");
    expect(failure.description).toContain("1006");
  });
});

describe("LIVE_DICTATION_FLUSH_TIMEOUT_MS", () => {
  it("waits a few seconds for the flushed final after CloseStream", () => {
    expect(LIVE_DICTATION_FLUSH_TIMEOUT_MS).toBe(3000);
  });
});

describe("planLiveSpanUpdate", () => {
  it("anchors the first interim at the end of the prompt with a word boundary", () => {
    const plan = planLiveSpanUpdate("Fix the bug", null, "and then", "interim");
    expect(plan).toEqual({
      start: 11,
      end: 11,
      expectedText: undefined,
      replacement: " and then",
      span: { start: 11, end: 20, text: " and then" },
    });
  });

  it("adds no boundary after whitespace or at the start of an empty prompt", () => {
    expect(planLiveSpanUpdate("Fix ", null, "it", "interim")?.replacement).toBe("it");
    expect(planLiveSpanUpdate("", null, "it", "interim")?.replacement).toBe("it");
  });

  it("replaces the current span with the refined interim", () => {
    const span = { start: 11, end: 20, text: " and then" };
    const plan = planLiveSpanUpdate("Fix the bug and then", span, "and then ship", "interim");
    expect(plan).toEqual({
      start: 11,
      end: 20,
      expectedText: " and then",
      replacement: " and then ship",
      span: { start: 11, end: 25, text: " and then ship" },
    });
  });

  it("commits the final over the span with a trailing space and clears it", () => {
    const span = { start: 11, end: 20, text: " and then" };
    const plan = planLiveSpanUpdate("Fix the bug and then", span, "And then ship it.", "commit");
    expect(plan).toEqual({
      start: 11,
      end: 20,
      expectedText: " and then",
      replacement: " And then ship it. ",
      span: null,
    });
  });

  it("re-anchors at the end when the prompt no longer holds the span", () => {
    const span = { start: 11, end: 20, text: " and then" };
    const plan = planLiveSpanUpdate("Fix the bug, and then", span, "and then", "interim");
    expect(plan?.start).toBe(21);
    expect(plan?.expectedText).toBeUndefined();
    expect(plan?.span).toEqual({ start: 21, end: 30, text: " and then" });
  });

  it("deletes the span for an empty interim and does nothing without one", () => {
    const span = { start: 11, end: 20, text: " and then" };
    expect(planLiveSpanUpdate("Fix the bug and then", span, "", "interim")).toEqual({
      start: 11,
      end: 20,
      expectedText: " and then",
      replacement: "",
      span: null,
    });
    expect(planLiveSpanUpdate("Fix the bug", null, "", "interim")).toBeNull();
  });
});
