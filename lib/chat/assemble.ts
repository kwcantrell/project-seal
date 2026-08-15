import "server-only";

import { readUIMessageStream } from "ai";

import type { SealUIMessageChunk } from "@/lib/claude/ui-stream";
import type { SealUIMessage } from "@/lib/claude/ui-message";

/**
 * Folds a turn's emitted chunks back into the single message they describe.
 *
 * The live path never needs this — the browser's `useChat` does the same fold
 * incrementally — but the persistence path does, and doing it with the SDK's own
 * reader rather than a hand-written reducer is the whole point: a stored
 * transcript and a live one are then folded by identical code, so they cannot
 * render differently. (That was the argument for keeping `foldEvents` pure in
 * `events.ts`; the same reasoning now points at the SDK's implementation.)
 *
 * Returns null when the chunks contain no message at all — a turn that failed
 * before `start` — because writing an empty assistant row would put a message in
 * the transcript that never existed. It also returns null for a message with no
 * id, which is the same failure wearing a different shape: `readUIMessageStream`
 * seeds its state with `""` and only the `start` chunk's `messageId` replaces it
 * (`ai@7.0.65`), so a turn whose mapper forgot to stamp one would assemble a
 * perfectly good message named `""` — and `messages.id` is a primary key, so
 * every such message in the project would upsert onto a single row. Refusing
 * here makes that a logged failure rather than a transcript that quietly keeps
 * only its most recent answer.
 */
export async function assembleMessage(
  chunks: readonly SealUIMessageChunk[],
): Promise<SealUIMessage | null> {
  const stream = new ReadableStream<SealUIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  let latest: SealUIMessage | null = null;

  // Each iteration is a fuller snapshot of the same message, so the last one
  // wins. `terminateOnError` stays false: a turn that errored mid-way still has
  // a partial transcript worth keeping, and that partial is exactly what the
  // reader has accumulated by then.
  for await (const message of readUIMessageStream<SealUIMessage>({
    stream,
    onError: (cause) => {
      console.error("[chat] failed to assemble a message for persistence:", cause);
    },
  })) {
    latest = message;
  }

  if (latest && !latest.id) {
    console.error(
      "[chat] refusing to persist an assistant message with no id; the turn's `start` chunk carried no messageId",
    );
    return null;
  }

  return latest;
}
