import { describe, expect, it } from "vite-plus/test";
import { isCompactCommandText, providerCompactAcceptsInstructions } from "./compactCommand";

describe("providerCompactAcceptsInstructions", () => {
  it("is true for Claude, whose /compact reads the rest of the message", () => {
    expect(providerCompactAcceptsInstructions("claudeAgent")).toBe(true);
  });

  it("is false for other and unknown providers", () => {
    expect(providerCompactAcceptsInstructions("codex")).toBe(false);
    expect(providerCompactAcceptsInstructions(null)).toBe(false);
    expect(providerCompactAcceptsInstructions(undefined)).toBe(false);
  });
});

describe("isCompactCommandText", () => {
  it("matches the bare command whatever the provider", () => {
    expect(isCompactCommandText("/compact")).toBe(true);
    expect(isCompactCommandText("/compact", { acceptsInstructions: true })).toBe(true);
  });

  it("ignores case and surrounding whitespace", () => {
    expect(isCompactCommandText("  /Compact \n")).toBe(true);
  });

  it("matches trailing instructions only where the provider takes them", () => {
    const text = "/compact Keep the slice plan and the next action.";
    expect(isCompactCommandText(text, { acceptsInstructions: true })).toBe(true);
    expect(isCompactCommandText(text, { acceptsInstructions: false })).toBe(false);
    expect(isCompactCommandText(text)).toBe(false);
  });

  it("matches instructions that start on the next line", () => {
    expect(isCompactCommandText("/compact\nKeep the plan.", { acceptsInstructions: true })).toBe(
      true,
    );
  });

  it("does not match other commands that share the prefix", () => {
    expect(isCompactCommandText("/compaction", { acceptsInstructions: true })).toBe(false);
    expect(isCompactCommandText("/compact-all now", { acceptsInstructions: true })).toBe(false);
  });

  it("does not match the command inside a longer message", () => {
    expect(isCompactCommandText("please /compact", { acceptsInstructions: true })).toBe(false);
    expect(isCompactCommandText("", { acceptsInstructions: true })).toBe(false);
  });
});
