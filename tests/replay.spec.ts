import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { ChatEvent } from "@/lib/claude/events";
import { emptyTurn, foldEvents, splitLines } from "@/lib/claude/events";
import { createNormalizer } from "@/lib/claude/normalize";

/**
 * Replays a real recorded CLI transcript through the parser and the reducer.
 *
 * This is the characterisation suite for `normalize.ts` and `events.ts`: it was
 * written against actual output from Claude Code 2.1.231 and is the reason the
 * pin in `docker/Dockerfile` matters. Bumping the CLI without re-running this is
 * how the renderer silently starts mis-reading turns.
 *
 * The fixture is not a toy. It carries a thinking block, a `Write` tool call
 * with its result, a 728-character text block, and the two traps that cost the
 * most to discover:
 *
 *   1. `index` restarts at 0 in the second message, so anything keyed on the
 *      CLI's own index collides across messages.
 *   2. The aggregated `assistant` frame repeats text that already arrived as
 *      deltas, so a naive reducer renders everything twice.
 */

const FIXTURE = fileURLToPath(
  new URL("./fixtures/turn-with-thinking-and-tool.ndjson", import.meta.url),
);
const raw = readFileSync(FIXTURE, "utf8");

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

/** The transcript, normalized and stamped exactly as `runTurn` would stamp it. */
function replay() {
  const normalizer = createNormalizer();
  let seq = 0;
  const events: ChatEvent[] = [];
  for (const line of whole) {
    for (const event of normalizer.push(JSON.parse(line))) {
      events.push({ ...event, seq: seq++ } as ChatEvent);
    }
  }
  return { normalizer, events, state: foldEvents(emptyTurn("t", 0), events) };
}

describe("normalize + foldEvents over a real transcript", () => {
  const { normalizer, events, state } = replay();

  const text = state.blocks.filter((b) => b.kind === "text");
  const thinking = state.blocks.filter((b) => b.kind === "thinking");
  const tools = state.blocks.filter((b) => b.kind === "tool_use");

  it("captures the session id from the init frame", () => {
    expect(normalizer.sessionId()).not.toBeNull();
  });

  it("reports subscription auth rather than an API key", () => {
    // The most expensive silent failure available: everything works and is
    // billed per token against the API instead of the sandbox's own login.
    expect(normalizer.apiKeySource()).toBe("none");
  });

  it("sees the result frame and reports success", () => {
    expect(normalizer.finished()).toBe(true);
    expect(normalizer.resultOk()).toBe(true);
  });

  it("carries cost and duration", () => {
    expect(normalizer.cost()).not.toBeNull();
    expect(normalizer.duration()).not.toBeNull();
  });

  it("produces one thinking block", () => {
    expect(thinking).toHaveLength(1);
  });

  it("accumulates the thinking token estimate", () => {
    // The CLI does not forward reasoning text — the deltas are empty and carry
    // only a signature — so the token estimate is the whole contract the UI has.
    expect(thinking[0].tokens).toBeGreaterThan(0);
  });

  it("captures the text block", () => {
    expect(text).toHaveLength(1);
    expect(text[0].text.length).toBeGreaterThan(0);
  });

  it("captures the tool call and names it", () => {
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("Write");
  });

  it("parses the tool input from the aggregated frame", () => {
    expect(tools[0].input).toBeTypeOf("object");
    expect(tools[0].input).not.toBeNull();
  });

  it("attaches the tool result", () => {
    expect(tools[0].result).not.toBeNull();
    expect(tools[0].result?.isError).toBe(false);
  });

  it("closes every block", () => {
    expect(state.blocks.every((b) => b.done)).toBe(true);
  });

  it("leaves no result orphaned", () => {
    expect(Object.keys(state.pendingResults)).toHaveLength(0);
  });

  it("stamps seq with no gaps", () => {
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  });

  it("keeps block ordinals unique across messages", () => {
    // Trap 1: index restarts at 0 in the second message. Keying on the CLI's
    // index rather than our own ordinal collapses two blocks into one.
    const ordinals = state.blocks.map((b) => b.ordinal);
    expect(new Set(ordinals).size).toBe(ordinals.length);
  });

  it("does not double streamed text with the aggregated frame", () => {
    // Trap 2: the transcript's text block is 728 chars; a doubled render is 1456.
    const aggregated = whole
      .map((line) => JSON.parse(line))
      .filter((frame) => frame.type === "assistant")
      .flatMap((frame) => frame.message.content)
      .filter((content: { type: string }) => content.type === "text");
    expect(text[0].text.length).toBe(aggregated[0].text.length);
  });
});

describe("foldEvents robustness", () => {
  const { events, state } = replay();

  it("reproduces the transcript when events are resorted by seq", () => {
    const shuffled = events.slice().reverse();
    const reordered = foldEvents(
      emptyTurn("t", 0),
      shuffled.slice().sort((a, b) => a.seq - b.seq),
    );
    expect(reordered.blocks).toEqual(state.blocks);
  });

  it("is idempotent under duplicate delivery", () => {
    // A reconnect can replay events the client already folded.
    expect(foldEvents(emptyTurn("t", 0), events.concat(events)).blocks).toEqual(
      state.blocks,
    );
  });

  it("reconciles a tool_result that arrives before its tool_use", () => {
    const swapped = events.slice();
    const index = swapped.findIndex((e) => e.type === "tool_result");
    const [result] = swapped.splice(index, 1);
    swapped.unshift(result);

    // Re-stamp rather than reuse the original seq values: foldEvents drops
    // anything at or below lastSeq, so the moved event would be discarded as a
    // duplicate instead of being reordered, and the test would prove nothing.
    const folded = foldEvents(
      emptyTurn("t", 0),
      swapped.map((event, i) => ({ ...event, seq: i }) as ChatEvent),
    );

    const tool = folded.blocks.find((b) => b.kind === "tool_use");
    expect(tool?.result).not.toBeNull();
    expect(Object.keys(folded.pendingResults)).toHaveLength(0);
  });
});
