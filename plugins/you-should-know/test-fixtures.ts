import type { RecordedEvent } from "./transcript.js";

/** Builds a thread's event log the way bb records it. */
export function eventLog(start = 1, startedAt = 1_000_000) {
  const events: RecordedEvent[] = [];
  let seq = start;
  let clock = startedAt;
  const push = (type: string, data: unknown, advanceMs = 1_000) => {
    clock += advanceMs;
    events.push({ seq: seq++, type, createdAt: clock, data });
  };
  return {
    events,
    user(text: string) {
      push("client/turn/requested", { initiator: "user", input: [{ type: "text", text }] });
      push("turn/started", {});
      return this;
    },
    command(command: string, output: string, advanceMs = 1_000) {
      push("item/completed", { item: { type: "commandExecution", id: `i${seq}`, command, status: "completed", aggregatedOutput: output } }, advanceMs);
      return this;
    },
    edit(filePath: string, diff: string) {
      push("item/completed", { item: { type: "fileChange", id: `i${seq}`, status: "completed", changes: [{ kind: "update", path: filePath, diff }] } });
      return this;
    },
    reasoning(text: string) {
      push("item/completed", { item: { type: "reasoning", id: `i${seq}`, content: [text] } });
      return this;
    },
    reply(text: string, advanceMs = 1_000) {
      push("item/completed", { item: { type: "agentMessage", id: `i${seq}`, text } }, advanceMs);
      push("turn/completed", { status: "completed" }, 0);
      return this;
    },
  };
}

/** A long turn that adds retries around a payment call and glosses over it. */
export function paymentRetryTurn() {
  return eventLog()
    .user("Checkout keeps timing out. Make it more reliable.")
    .command("rg chargeCard src", "src/checkout.ts:12: await chargeCard(order)")
    .command("cat src/checkout.ts", "export async function checkout(order) { await chargeCard(order) }")
    .edit("src/checkout.ts", "-  await chargeCard(order)\n+  await withRetry(() => chargeCard(order), { tries: 3, timeoutMs: 15000 })")
    .command("npm test", "12 passing")
    .command("git diff --stat", " src/checkout.ts | 2 +-")
    .reply("Done. I added automatic retries to the payment call, a 15s timeout, and logging. Tests pass.");
}
