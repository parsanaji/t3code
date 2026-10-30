import { describe, expect, it } from "vite-plus/test";
import {
  buildTranscriptionRequest,
  describeMicrophoneFailure,
  describeTranscriptionFailure,
  formatRecordingDuration,
  normalizeTranscript,
  parseTranscriptionResponse,
  pickRecordingMimeType,
  recordingFileName,
  transcriptionRequestUrl,
} from "./voiceDictation.logic";

describe("pickRecordingMimeType", () => {
  it("prefers webm/opus and falls through the list", () => {
    expect(pickRecordingMimeType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickRecordingMimeType((type) => type === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecordingMimeType(() => false)).toBeNull();
  });
});

describe("recordingFileName", () => {
  it("matches the extension to the container", () => {
    expect(recordingFileName("audio/webm;codecs=opus")).toBe("dictation.webm");
    expect(recordingFileName("audio/mp4")).toBe("dictation.m4a");
    expect(recordingFileName("audio/ogg;codecs=opus")).toBe("dictation.ogg");
    expect(recordingFileName(null)).toBe("dictation.webm");
  });
});

describe("transcriptionRequestUrl", () => {
  it("appends the transcriptions path to an API root", () => {
    expect(transcriptionRequestUrl("https://api.groq.com/openai/v1")).toBe(
      "https://api.groq.com/openai/v1/audio/transcriptions",
    );
    expect(transcriptionRequestUrl("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1/audio/transcriptions",
    );
  });

  it("keeps a base that already names the endpoint", () => {
    expect(transcriptionRequestUrl("http://127.0.0.1:8080/v1/audio/transcriptions/")).toBe(
      "http://127.0.0.1:8080/v1/audio/transcriptions",
    );
  });
});

describe("buildTranscriptionRequest", () => {
  const audio = new Blob([new Uint8Array(16)], { type: "audio/webm" });

  it("sends the multipart fields OpenAI-compatible APIs expect", () => {
    const request = buildTranscriptionRequest(
      {
        apiKey: " gsk_test ",
        baseUrl: "https://api.groq.com/openai/v1",
        model: "whisper-large-v3-turbo",
        language: "en",
      },
      audio,
      "audio/webm;codecs=opus",
    );
    expect(request.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(request.headers).toEqual({ Authorization: "Bearer gsk_test" });
    expect(request.body.get("model")).toBe("whisper-large-v3-turbo");
    expect(request.body.get("language")).toBe("en");
    expect(request.body.get("response_format")).toBe("json");
    expect(request.body.get("temperature")).toBe("0");
    const file = request.body.get("file");
    expect(file).toBeInstanceOf(File);
    expect((file as File).name).toBe("dictation.webm");
    expect((file as File).size).toBe(16);
  });

  it("omits the language when auto-detecting", () => {
    const request = buildTranscriptionRequest(
      { apiKey: "k", baseUrl: "https://x.test/v1", model: "m", language: null },
      audio,
      null,
    );
    expect(request.body.has("language")).toBe(false);
    expect(request.body.has("file")).toBe(true);
  });
});

describe("transcript parsing", () => {
  it("normalizes whitespace and rejects blanks", () => {
    expect(normalizeTranscript("  Hello,\n  world.  ")).toBe("Hello, world.");
    expect(normalizeTranscript("   ")).toBeNull();
    expect(parseTranscriptionResponse({ text: " fix the   login bug " })).toBe("fix the login bug");
    expect(parseTranscriptionResponse({ text: "" })).toBeNull();
    expect(parseTranscriptionResponse({ error: "nope" })).toBeNull();
    expect(parseTranscriptionResponse("text")).toBeNull();
    expect(parseTranscriptionResponse(null)).toBeNull();
  });
});

describe("describeTranscriptionFailure", () => {
  const base = { url: "https://x.test/v1/audio/transcriptions", model: "m" };

  it("names the common HTTP failures", () => {
    expect(describeTranscriptionFailure({ ...base, status: 401, body: "" }).title).toBe(
      "Transcription API key rejected",
    );
    expect(describeTranscriptionFailure({ ...base, status: 404, body: "" }).description).toContain(
      base.url,
    );
    expect(describeTranscriptionFailure({ ...base, status: 413, body: "" }).title).toBe(
      "Recording too large",
    );
    expect(describeTranscriptionFailure({ ...base, status: 429, body: "" }).title).toBe(
      "Transcription rate limited",
    );
    expect(describeTranscriptionFailure({ ...base, status: 503, body: "" }).title).toBe(
      "Transcription service error",
    );
  });

  it("quotes a short excerpt of other error bodies", () => {
    const failure = describeTranscriptionFailure({
      ...base,
      status: 400,
      body: `{"error": {"message": "${"x".repeat(400)}"}}`,
    });
    expect(failure.title).toBe("Transcription failed");
    expect(failure.description.startsWith("HTTP 400: ")).toBe(true);
    expect(failure.description.length).toBeLessThan(320);
  });
});

describe("describeMicrophoneFailure", () => {
  it("maps getUserMedia errors to actionable messages", () => {
    const named = (name: string) => Object.assign(new Error("boom"), { name });
    expect(describeMicrophoneFailure(named("NotAllowedError")).title).toBe(
      "Microphone access denied",
    );
    expect(describeMicrophoneFailure(named("NotFoundError")).title).toBe("No microphone found");
    expect(describeMicrophoneFailure(named("NotReadableError")).title).toBe("Microphone is busy");
    expect(describeMicrophoneFailure(new Error("weird")).description).toBe("weird");
    expect(describeMicrophoneFailure(undefined).title).toBe("Couldn't start recording");
  });
});

describe("formatRecordingDuration", () => {
  it("renders m:ss", () => {
    expect(formatRecordingDuration(0)).toBe("0:00");
    expect(formatRecordingDuration(7_400)).toBe("0:07");
    expect(formatRecordingDuration(65_000)).toBe("1:05");
    expect(formatRecordingDuration(-5)).toBe("0:00");
  });
});
