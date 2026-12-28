/**
 * THE FIRST PIECE OF AN ANSWER, as both surfaces read it: the pi CLI's streamed
 * message and a durable chat's committed live partial (Pi Roam).
 *
 * The fallback status ("⚠ offline — waiting for the network", or the next
 * model promised while pi retried) has done its job once the model is writing:
 * it comes down at the first text, thinking or tool call, not when the turn
 * ends. A later failure sets it again through the same path as before.
 *
 * Framework-free: no pi and no Node imports.
 */
export function hasAnswerPiece(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    const piece = part as Record<string, unknown>;
    if (piece.type === "text" && typeof piece.text === "string" && piece.text !== "") return true;
    if (piece.type === "thinking" && typeof piece.thinking === "string" && piece.thinking !== "") return true;
    if (piece.type === "toolCall") return true;
  }
  return false;
}
