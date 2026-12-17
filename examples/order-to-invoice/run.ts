// From order to invoice: a person and an AI agent work in the same small ERP, and the same rules stop both.
// The agent is scripted here, so the example runs without a model or an API key.
import { readFileSync } from "node:fs";
import { connect, openDb, readCommands, runCommands, setup } from "../../src/index.js";

type Item = { id: string; state: string; revision: number };

const db = await openDb("pglite:memory");
try {
  await setup(db);
  const built = await runCommands(db, readCommands(readFileSync(new URL("./order-to-invoice.jsonl", import.meta.url), "utf8")));
  if (!built.ok) throw new Error(JSON.stringify(built.result.at(-1)));
  console.log("Built a small ERP: articles, orders, invoices and 2 rules.\n");

  const people = { person: connect(async () => db, "Maria"), agent: connect(async () => db, "ai-agent") };
  const label = { person: "Maria (person)", agent: "Agent (AI)" };
  type Who = keyof typeof people;
  const say = (who: Who, what: string, result: string) => console.log(`${label[who].padEnd(15)} ${what.padEnd(30)} -> ${result}`);
  const create = async (who: Who, type: string, values: Record<string, unknown>) =>
    (await people[who].call("object.create", { type, values })).object as Item;
  const attempt = async (who: Who, what: string, work: () => Promise<string>) => {
    try {
      say(who, what, await work());
    } catch (e) {
      say(who, what, `stopped: ${(e as Error).message}`);
    }
  };

  let pump = await create("person", "article", { name: "Pump", stock: 4 });
  const order = await create("person", "order", { customer: "Miller Ltd", article: pump.id, quantity: 10 });
  say("person", "takes an order for 10 pumps", order.state);
  const invoice = await create("agent", "invoice", { order: order.id, total: 1290 });
  say("agent", "prepares the invoice", invoice.state);

  // Shipping changes the order and the stock in one batch: either both happen or neither.
  const ship = (left: number) => async () => {
    await people.agent.call("object.batch", {
      steps: [
        { command: "object.update", input: { type: "order", id: order.id, expected_revision: order.revision, state: "shipped" } },
        { command: "object.update", input: { type: "article", id: pump.id, expected_revision: pump.revision, values: { stock: left } } },
      ],
    });
    return `shipped, ${left} pumps left`;
  };
  const send = async () =>
    ((await people.agent.call("object.update", { type: "invoice", id: invoice.id, expected_revision: invoice.revision, state: "sent" })).object as Item).state;

  await attempt("agent", "ships the order", ship(0));
  await attempt("agent", "sends the invoice", send);
  await attempt("person", "receives 10 pumps", async () => {
    pump = (await people.person.call("object.update", { type: "article", id: pump.id, expected_revision: pump.revision, values: { stock: 14 } })).object as Item;
    return "14 in stock";
  });
  await attempt("agent", "ships the order", ship(4));
  await attempt("agent", "sends the invoice", send);

  console.log("\nHistory, every step with its author:");
  for (const [type, id] of [["article", pump.id], ["order", order.id], ["invoice", invoice.id]] as const) {
    const { history } = (await people.person.call("object.get", { type, id, history: true })) as { history: Record<string, unknown>[] };
    for (const h of history) console.log(`  ${id.padEnd(10)} ${h.revision}  ${String(h.by).padEnd(9)} ${String(h.state ?? "").padEnd(10)} ${JSON.stringify(h.values)}`);
  }
} finally {
  await db.close();
}
