const COMPACT_COMMAND = "/compact";

/** Claude's own `/compact` reads the rest of the message as summary instructions. */
export function providerCompactAcceptsInstructions(driverKind: string | null | undefined): boolean {
  return driverKind === "claudeAgent";
}

/**
 * Whether a user message is a manual compaction request.
 *
 * The bare command compacts on every provider that offers it. With trailing
 * text it still compacts on a provider whose command takes instructions; on
 * any other provider that message is an ordinary prompt.
 */
export function isCompactCommandText(
  text: string,
  options: { readonly acceptsInstructions?: boolean } = {},
): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized === COMPACT_COMMAND) return true;
  return (
    options.acceptsInstructions === true &&
    normalized.startsWith(COMPACT_COMMAND) &&
    /\s/u.test(normalized.charAt(COMPACT_COMMAND.length))
  );
}
