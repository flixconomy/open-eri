// Plays the repair shop: a person and an AI agent work on the same repair, and the same rules stop both.
// The agent is scripted here, so the example runs without a model or an API key.
import { readFileSync } from "node:fs";
import { connect, openDb, readCommands, runCommands, setup } from "../../src/index.js";

type Repair = { id: string; state: string; revision: number };

const db = await openDb("pglite:memory");
try {
  await setup(db);
  const built = await runCommands(db, readCommands(readFileSync(new URL("./repair-shop.jsonl", import.meta.url), "utf8")));
  if (!built.ok) throw new Error(JSON.stringify(built.result.at(-1)));
  console.log("Built a repair shop: 1 type, 4 states, 2 rules.\n");

  const as = { person: connect(async () => db, "Maria"), agent: connect(async () => db, "ai-agent") };
  const label = { person: "Maria (person)", agent: "Agent (AI)" };
  const say = (who: "person" | "agent", what: string, result: string) => console.log(`${label[who].padEnd(15)} ${what.padEnd(37)} -> ${result}`);

  let repair = (await as.person.call("object.create", { type: "repair", values: { device: "Espresso machine" } })).object as Repair;
  say("person", "brings in an espresso machine", repair.state);

  const step = async (who: "person" | "agent", what: string, change: Record<string, unknown>) => {
    try {
      repair = (await as[who].call("object.update", { type: "repair", id: repair.id, expected_revision: repair.revision, ...change })).object as Repair;
      say(who, what, repair.state);
    } catch (e) {
      say(who, what, `stopped: ${(e as Error).message}`);
    }
  };
  await step("agent", "marks it as diagnosed", { state: "diagnosed" });
  await step("agent", "writes the diagnosis and tries again", { state: "diagnosed", values: { diagnosis: "Worn pump seal", price: 89 } });
  await step("person", "repairs it", { state: "fixed" });
  await step("person", "hands it back", { state: "returned" });
  await step("agent", "books the payment", { values: { paid: "2026-01-05" } });
  await step("person", "hands it back", { state: "returned" });

  const { history } = (await as.person.call("object.get", { type: "repair", id: repair.id, history: true })) as { history: Record<string, unknown>[] };
  console.log("\nHistory, every step with its author:");
  for (const h of history) console.log(`  ${h.revision}  ${String(h.by).padEnd(9)} ${String(h.state).padEnd(10)} ${JSON.stringify(h.values)}`);
} finally {
  await db.close();
}
