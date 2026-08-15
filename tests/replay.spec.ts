import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readUIMessageStream } from "ai";
import { describe, expect, it, vi } from "vitest";

import { assembleMessage } from "@/lib/chat/assemble";
import type { ChatEvent } from "@/lib/claude/events";
import { splitLines } from "@/lib/claude/events";
import { createNormalizer } from "@/lib/claude/normalize";
import { SEAL_METADATA_KEY } from "@/lib/claude/ui-message";
import type { SealUIMessage } from "@/lib/claude/ui-message";
import { createUIMapper } from "@/lib/claude/ui-stream";
import type { SealUIMessageChunk } from "@/lib/claude/ui-stream";

/**
 * Replays real recorded CLI transcripts through the whole server pipeline:
 * `splitLines` → `createNormalizer` → `createUIMapper`.
 *
 * This is the characterisation suite for that pipeline. It was written against
 * actual output from Claude Code 2.1.231 and is the reason the pin in
 * `docker/Dockerfile` matters — bumping the CLI without re-running this is how
 * the renderer silently starts mis-reading turns.
 *
 * What makes chunk-level assertions worth writing rather than folding to a
 * message and inspecting that: `processUIMessageStream`, which is what `useChat`
 * and `readUIMessageStream` both run, *throws* on a delta whose part was never
 * opened and on an output for a tool call it has not seen. Those are ordering
 * bugs the mapper can only avoid by emitting chunks in a legal order, and the
 * order is invisible once the message has been folded. The final suite here
 * folds anyway, as the end-to-end proof that the order the others assert on is
 * one the SDK accepts.
 */

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}.ndjson`, import.meta.url)), "utf8");

const raw = fixture("turn-with-thinking-and-tool");

/** Re-splits the whole transcript using a fixed chunk size. */
function linesFor(chunkSize: number): string[] {
  const out: string[] = [];
  let carry = "";
  for (let i = 0; i < raw.length; i += chunkSize) {
    const result = splitLines(carry, raw.slice(i, i + chunkSize));
    carry = result.carry;
    out.push(...result.lines);
  }
  if (carry.trim()) out.push(carry);
  return out;
}

const whole = linesFor(raw.length);

describe("splitLines", () => {
  // The network decides where chunks break, never the protocol. A frame here
  // routinely spans several reads — this transcript's largest record is far
  // bigger than a TCP segment.
  it.each([1, 2, 3, 7, 64, 1024, 65536])(
    "reassembles identically at chunk size %i",
    (size) => {
      expect(linesFor(size)).toEqual(whole);
    },
  );

  it("yields only valid JSON records", () => {
    expect(whole.length).toBeGreaterThan(0);
    for (const line of whole) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("never severs a multi-byte codepoint", () => {
    const payload = JSON.stringify({ type: "x", text: "héllo — 日本語 🎉" }) + "\n";
    let carry = "";
    const lines: string[] = [];
    for (const character of payload) {
      const result = splitLines(carry, character);
      carry = result.carry;
      lines.push(...result.lines);
    }
    expect(lines).toEqual([payload.trimEnd()]);
  });

  it("drops the 2 KB whitespace priming line", () => {
    // The route sends it so Safari releases the response to the page. Both ends
    // share this splitter precisely so it never reaches JSON.parse.
    const result = splitLines("", " ".repeat(2048) + "\n" + '{"type":"ok"}' + "\n");
    expect(result.lines).toEqual(['{"type":"ok"}']);
  });
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The message id the server mints per turn, fixed here so it is assertable.
 *
 * A real one is a uuid from `startLiveTurn`. What matters is that the *same*
 * value reaches the `start` chunk on every path, because it is the primary key
 * the assembled message is stored under.
 */
const MESSAGE_ID = "message-under-test";

/**
 * Normalizes a transcript and stamps it exactly as `runTurn` does — including
 * the two events the normalizer never produces. `turn_start` and `turn_end` are
 * not decoration here: they carry the metadata the mapper puts on the message,
 * and a stream without them has no `start` chunk at all.
 */
function eventsFor(lines: string[]) {
  const normalizer = createNormalizer();
  const events: ChatEvent[] = [];
  let seq = 0;
  const stamp = (event: object) => events.push({ ...event, seq: seq++ } as ChatEvent);

  stamp({ type: "turn_start", turnId: "turn", sessionId: "session", at: 0 });
  for (const line of lines) {
    for (const event of normalizer.push(JSON.parse(line))) stamp(event);
  }
  stamp({
    type: "turn_end",
    ok: normalizer.resultOk(),
    subtype: normalizer.resultSubtype(),
    costUsd: normalizer.cost(),
    durationMs: normalizer.duration() ?? 0,
  });

  return { normalizer, events };
}

/** A fixed clock, so a `data-ping` is an assertable value rather than a moment. */
function mapAll(events: ChatEvent[]): SealUIMessageChunk[] {
  const mapper = createUIMapper({
    agent: "default",
    sessionId: "session",
    messageId: MESSAGE_ID,
    now: () => 1_700_000,
  });
  return events.flatMap((event) => mapper.push(event));
}

/** Chunk types in order, with runs collapsed — the shape of a turn. */
const shape = (chunks: SealUIMessageChunk[]) =>
  chunks.map((chunk) => chunk.type).filter((type, i, all) => type !== all[i - 1]);

const find = <T extends SealUIMessageChunk["type"]>(
  chunks: SealUIMessageChunk[],
  type: T,
): Extract<SealUIMessageChunk, { type: T }>[] =>
  chunks.filter((chunk): chunk is Extract<SealUIMessageChunk, { type: T }> => chunk.type === type);

/**
 * Every rule `processUIMessageStream` enforces about text and reasoning parts,
 * checked without running it: a delta only inside its own start/end, no id
 * opened twice, nothing left open at the end.
 */
function auditBlocks(chunks: SealUIMessageChunk[]) {
  const open = new Set<string>();
  const closed = new Set<string>();
  const violations: string[] = [];

  for (const chunk of chunks) {
    if (chunk.type === "text-start" || chunk.type === "reasoning-start") {
      if (open.has(chunk.id) || closed.has(chunk.id)) violations.push(`reopened ${chunk.id}`);
      open.add(chunk.id);
    } else if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
      if (!open.has(chunk.id)) violations.push(`delta outside ${chunk.id}`);
    } else if (chunk.type === "text-end" || chunk.type === "reasoning-end") {
      if (!open.has(chunk.id)) violations.push(`end without start ${chunk.id}`);
      open.delete(chunk.id);
      closed.add(chunk.id);
    }
  }

  return { violations, stillOpen: [...open], closed: [...closed] };
}

/** Folds chunks with the SDK's own reader — the same code `useChat` runs. */
async function fold(chunks: SealUIMessageChunk[]): Promise<SealUIMessage> {
  const stream = new ReadableStream<SealUIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  let latest: SealUIMessage | null = null;
  for await (const message of readUIMessageStream<SealUIMessage>({
    stream,
    // Default is to swallow; a swallowed UIMessageStreamError is exactly the
    // failure this suite exists to catch, so it has to become a test failure.
    onError: (cause) => {
      throw cause;
    },
  })) {
    latest = message;
  }

  expect(latest).not.toBeNull();
  return latest as SealUIMessage;
}

/* -------------------------------------------------------------------------- */
/* A thinking block, a tool call, and a text answer                           */
/* -------------------------------------------------------------------------- */

describe("createUIMapper over a real transcript", () => {
  const { normalizer, events } = eventsFor(whole);
  const chunks = mapAll(events);

  it("emits the turn in transcript order", () => {
    // The model thought, wrote a file, saw the result, then answered. Any
    // reshuffling of these — a text part before the tool it describes, an output
    // before the input it belongs to — is a rendering bug this pins down.
    expect(shape(chunks)).toEqual([
      "start",
      "reasoning-start",
      "data-thinking",
      "reasoning-end",
      "tool-input-start",
      "tool-input-delta",
      "tool-input-available",
      "tool-output-available",
      "text-start",
      "text-delta",
      "text-end",
      "message-metadata",
      "finish",
    ]);
  });

  it("opens and closes every text and reasoning block exactly once", () => {
    const audit = auditBlocks(chunks);
    expect(audit.violations).toEqual([]);
    expect(audit.stillOpen).toEqual([]);
    expect(audit.closed).toEqual(["reasoning-0", "text-2"]);
  });

  it("carries the agent and session on the opening chunk", () => {
    expect(find(chunks, "start")[0].messageMetadata).toEqual({
      agent: "default",
      sessionId: "session",
      status: "streaming",
    });
  });

  it("names the message on the opening chunk, and only there", () => {
    // `processUIMessageStream` reads the id from this chunk and nowhere else,
    // on both sides: `useChat` in the browser and `readUIMessageStream` in
    // `lib/chat/assemble.ts`. Without it the browser keeps the id it generated
    // and the server assembles a message called `""` — which, since
    // `messages.id` is a primary key, means every assistant message in the
    // project upserts onto one row.
    const starts = find(chunks, "start");
    expect(starts).toHaveLength(1);
    expect(starts[0].messageId).toBe(MESSAGE_ID);
  });

  it("names the tool before its input has finished streaming", () => {
    // The whole reason the call is announced from a synthetic id: the UI can say
    // "Write" while the arguments are still arriving.
    const start = find(chunks, "tool-input-start")[0];
    expect(start.toolName).toBe("Write");
    expect(start.dynamic).toBe(true);

    const deltaIndex = chunks.findIndex((chunk) => chunk.type === "tool-input-delta");
    expect(deltaIndex).toBeGreaterThan(chunks.indexOf(start));
  });

  it("resolves the CLI's tool id onto the synthetic one, input and output alike", () => {
    const [start] = find(chunks, "tool-input-start");
    const [available] = find(chunks, "tool-input-available");
    const [output] = find(chunks, "tool-output-available");

    expect(available.toolCallId).toBe(start.toolCallId);
    expect(output.toolCallId).toBe(start.toolCallId);
    // Never the CLI's own `toolu_…`, which does not exist when the block opens.
    expect(start.toolCallId).not.toMatch(/^toolu_/);
    expect(available.input).toMatchObject({ file_path: expect.any(String) });
  });

  it("reconciles the thinking estimate on the reasoning part's id", () => {
    // The CLI forwards no reasoning text — the deltas are empty and carry only a
    // signature — so this count is the entire contract the UI has while a model
    // thinks. Sharing the reasoning id is what makes it update in place instead
    // of appending a part per estimate.
    const [reasoning] = find(chunks, "reasoning-start");
    const thinking = find(chunks, "data-thinking");

    expect(thinking.length).toBeGreaterThan(0);
    expect(thinking.every((chunk) => chunk.id === reasoning.id)).toBe(true);

    const tokens = thinking.map((chunk) => chunk.data.tokens);
    expect(tokens[tokens.length - 1]).toBeGreaterThan(0);
    // Cumulative, and only ever emitted on an increase.
    expect(tokens).toEqual([...tokens].sort((a, b) => a - b));
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it("does not double the streamed text with the aggregated frame", () => {
    // The trap that costs the most: the aggregated `assistant` frame repeats the
    // whole block, so a mapper that trusted it would render 1456 characters
    // where the transcript has 728.
    const streamed = find(chunks, "text-delta")
      .map((chunk) => chunk.delta)
      .join("");
    const aggregated = whole
      .map((line) => JSON.parse(line))
      .filter((frame) => frame.type === "assistant")
      .flatMap((frame) => frame.message.content)
      .filter((content: { type: string }) => content.type === "text");

    expect(streamed.length).toBe(aggregated[0].text.length);
  });

  it("lands cost, duration and the final status on the terminal metadata", () => {
    const [metadata] = find(chunks, "message-metadata");
    expect(metadata.messageMetadata).toEqual({
      costUsd: normalizer.cost(),
      durationMs: normalizer.duration(),
      status: "done",
    });
    expect(normalizer.cost()).toBeGreaterThan(0);
    expect(normalizer.duration()).toBeGreaterThan(0);
    expect(chunks[chunks.length - 1]).toEqual({ type: "finish", finishReason: "stop" });
  });

  it("reports subscription auth rather than an API key", () => {
    // The most expensive silent failure available: everything works and is
    // billed per token against the API instead of the sandbox's own login.
    expect(normalizer.apiKeySource()).toBe("none");
  });

  it("folds through the SDK's own reader into the parts the UI renders", async () => {
    const message = await fold(chunks);

    expect(message.parts.map((part) => part.type)).toEqual([
      "reasoning",
      "data-thinking",
      "dynamic-tool",
      "text",
    ]);
    expect(message.metadata).toEqual({
      agent: "default",
      sessionId: "session",
      costUsd: normalizer.cost(),
      durationMs: normalizer.duration(),
      status: "done",
    });

    const tool = message.parts.find((part) => part.type === "dynamic-tool");
    expect(tool).toMatchObject({ toolName: "Write", state: "output-available" });
  });

  it("assembles for the store under the id the stream announced", async () => {
    // Through the real `assembleMessage`, not the local `fold`: the persistence
    // path calls `readUIMessageStream` with no seed message, so the id it starts
    // from is `""` and only the `start` chunk can replace it. That row is keyed
    // on this value, and the browser's copy of the same message is keyed on it
    // too — which is what makes the stop endpoint's partial and this an upsert
    // onto one row rather than two answers in the transcript.
    const message = await assembleMessage(chunks);

    expect(message?.id).toBe(MESSAGE_ID);
    expect(message?.role).toBe("assistant");
  });

  it("refuses to assemble a message the stream never named", async () => {
    // The guard for the failure above, seen from the other side: an unnamed
    // message must not reach `saveMessage`, because every unnamed message in the
    // project would upsert onto the same primary key.
    const unnamed = chunks.map((chunk) =>
      chunk.type === "start" ? { ...chunk, messageId: undefined } : chunk,
    );

    // The refusal is asserted through its log, not only its return value: a
    // stream that failed to fold at all also returns null, and the two are
    // different bugs.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await assembleMessage(unnamed)).toBeNull();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("no id"));
    } finally {
      logged.mockRestore();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Delegation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A delegated turn — the general agent handing work to `nextjs-doctor`.
 *
 * The fixture's frame shapes were taken from a real delegated run in the
 * container, and what they establish is easy to get wrong twice: a subagent's
 * work arrives ONLY as aggregated `assistant`/`user` frames carrying
 * `parent_tool_use_id`, and never streams. Lose that flag on the way to the
 * chunks and a hand-off renders as one agent running everything and then
 * repeating itself.
 */
describe("delegation", () => {
  const { events } = eventsFor(fixture("turn-with-delegation").trim().split("\n"));
  const chunks = mapAll(events);

  const toolNamed = (name: string) =>
    find(chunks, "tool-input-start").find((chunk) => chunk.toolName === name);

  it("keeps the delegating call on the main thread", () => {
    expect(toolNamed("Agent")?.toolMetadata).toEqual({ nested: false });
  });

  it("marks the subagent's calls nested, on the chunk that opens them", () => {
    // Both of them: the skill it loaded and the probe it ran. `toolMetadata` is
    // carried onto the accumulated part by the SDK, so setting it here is what
    // `isNestedPart` reads later.
    expect(toolNamed("Skill")?.toolMetadata).toEqual({ nested: true });
    expect(toolNamed("mcp__inspect__inspect_vitals")?.toolMetadata).toEqual({ nested: true });
  });

  it("shows the subagent's work rather than hiding it", () => {
    // Attribution, not suppression — the probes it ran are the substance of a
    // profiling hand-off, and dropping them would leave an opaque Agent card.
    const nested = find(chunks, "tool-input-start").filter(
      (chunk) => chunk.toolMetadata?.nested === true,
    );
    expect(nested).toHaveLength(2);
  });

  it("attaches each output to the call it belongs to, across both levels", async () => {
    const message = await fold(chunks);
    const tools = message.parts.filter((part) => part.type === "dynamic-tool");

    expect(tools.map((tool) => tool.toolName)).toEqual([
      "Agent",
      "Skill",
      "mcp__inspect__inspect_vitals",
    ]);
    expect(tools.map((tool) => tool.state)).toEqual(Array(3).fill("output-available"));
    expect(tools.find((tool) => tool.toolName === "Agent")?.output).toContain("good");
    expect(
      tools.find((tool) => tool.toolName === "mcp__inspect__inspect_vitals")?.output,
    ).toContain("908");
  });

  it("leaves the streamed top-level text unnested", () => {
    const starts = find(chunks, "text-start");
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.every((chunk) => chunk.providerMetadata === undefined)).toBe(true);
    expect(
      find(chunks, "text-delta")
        .map((chunk) => chunk.delta)
        .join(" "),
    ).toContain("908 ms");
  });

  it("stamps a nested text block through providerMetadata", () => {
    // The fixture cannot reach this: `normalize.ts` ignores aggregated text
    // (it would double every streamed block), so today only tools ever arrive
    // nested. The path exists because `TextUIPart` has no `id` for an id-keyed
    // side-channel, and it is worth holding still for the model that streams a
    // subagent's prose.
    const mapper = createUIMapper({
      agent: "nextjs-doctor",
      sessionId: "session",
      messageId: MESSAGE_ID,
    });
    mapper.push({ type: "turn_start", seq: 0, turnId: "t", sessionId: "s", at: 0 });

    const [start] = mapper.push({
      type: "block_start",
      seq: 1,
      block: 0,
      kind: "text",
      nested: true,
    });

    expect(start).toEqual({
      type: "text-start",
      id: "text-0",
      providerMetadata: { [SEAL_METADATA_KEY]: { nested: true } },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Ordering the CLI does not guarantee                                        */
/* -------------------------------------------------------------------------- */

describe("mapper robustness", () => {
  it("reconciles a tool_result that arrives before its tool_use", async () => {
    // Trap 3 from `normalize.ts`: the `user` frame carrying a result is not
    // ordered against the `assistant` frame that names the tool. Unlike
    // `foldEvents`, which can park a result and attach it later, the chunk
    // stream has no way back — an output for a call the client has not seen
    // throws in `processUIMessageStream` and kills the turn.
    const { events } = eventsFor(whole);
    const moved = events.slice();
    const index = moved.findIndex((event) => event.type === "tool_result");
    const [result] = moved.splice(index, 1);
    moved.splice(1, 0, result);

    // Re-stamp rather than reuse the original values: the mapper drops anything
    // at or below the highest seq it has seen, so the moved event would be
    // discarded as a duplicate and the test would prove nothing.
    const chunks = mapAll(moved.map((event, i) => ({ ...event, seq: i }) as ChatEvent));

    const [start] = find(chunks, "tool-input-start");
    const outputs = find(chunks, "tool-output-available");
    expect(outputs).toHaveLength(1);
    expect(outputs[0].toolCallId).toBe(start.toolCallId);

    // And it has to survive the fold: `tool-input-available` rebuilds the whole
    // part and clears `output` while doing it, so an output released too early
    // is erased rather than merely misplaced.
    const tool = (await fold(chunks)).parts.find((part) => part.type === "dynamic-tool");
    expect(tool).toMatchObject({ state: "output-available" });
  });

  it("closes a block the CLI never stopped", () => {
    // `foldEvents` marks every block done at `turn_end` for the same reason: a
    // part left streaming spins forever, and the persisted message would record
    // a turn that is still running.
    const mapper = createUIMapper({
      agent: "default",
      sessionId: "session",
      messageId: MESSAGE_ID,
    });
    const chunks = [
      { type: "turn_start", seq: 0, turnId: "t", sessionId: "s", at: 0 },
      { type: "block_start", seq: 1, block: 0, kind: "text" },
      { type: "text_delta", seq: 2, block: 0, text: "cut off" },
      { type: "turn_end", seq: 3, ok: false, subtype: "error", costUsd: null, durationMs: 12 },
    ].flatMap((event) => mapper.push(event as ChatEvent));

    expect(auditBlocks(chunks).stillOpen).toEqual([]);
    expect(shape(chunks)).toEqual([
      "start",
      "text-start",
      "text-delta",
      "text-end",
      "message-metadata",
      "finish",
    ]);
  });

  it("keeps an error's scope, which the SDK's own error chunk would lose", () => {
    const mapper = createUIMapper({
      agent: "default",
      sessionId: "session",
      messageId: MESSAGE_ID,
    });
    mapper.push({ type: "turn_start", seq: 0, turnId: "t", sessionId: "s", at: 0 });

    expect(mapper.push({ type: "error", seq: 1, scope: "aborted", message: "stopped" })).toEqual([
      { type: "data-failure", data: { scope: "aborted", message: "stopped" } },
    ]);

    // An abort is not a failure, and `turn_end` has to tell the two apart from
    // the scope alone — nothing else in the terminal event says which happened.
    const end = mapper.push({
      type: "turn_end",
      seq: 2,
      ok: false,
      subtype: "aborted",
      costUsd: null,
      durationMs: 5,
    });
    expect(find(end, "message-metadata")[0].messageMetadata.status).toBe("aborted");
    expect(find(end, "finish")[0].finishReason).toBe("other");
  });

  it("keeps a ping out of the message it is holding open", () => {
    const mapper = createUIMapper({
      agent: "default",
      sessionId: "session",
      messageId: MESSAGE_ID,
      now: () => 42,
    });
    mapper.push({ type: "turn_start", seq: 0, turnId: "t", sessionId: "s", at: 0 });

    // Transient: it reaches `onData` and never becomes a part. A keep-alive that
    // accumulated parts would be a memory leak that also renders.
    expect(mapper.push({ type: "ping", seq: 1 })).toEqual([
      { type: "data-ping", data: { at: 42 }, transient: true },
    ]);
  });

  it("drops system frames rather than turning them into parts", () => {
    const mapper = createUIMapper({
      agent: "default",
      sessionId: "session",
      messageId: MESSAGE_ID,
    });
    mapper.push({ type: "turn_start", seq: 0, turnId: "t", sessionId: "s", at: 0 });
    expect(
      mapper.push({ type: "system", seq: 1, subtype: "rate_limit_event", data: {} }),
    ).toEqual([]);
  });

  it("is idempotent under duplicate delivery", () => {
    // An at-least-once checkpoint transport will redeliver. A second `text-start`
    // for the same id opens a second part and renders the turn twice.
    const { events } = eventsFor(whole);
    const mapper = createUIMapper({
      agent: "default",
      sessionId: "session",
      messageId: MESSAGE_ID,
      now: () => 0,
    });
    const chunks = events.concat(events).flatMap((event) => mapper.push(event));
    expect(chunks).toEqual(mapAll(events));
  });
});
