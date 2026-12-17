import { expect, it } from "vitest";
import { connect, openDb, setup } from "../src/index.js";

it("an entry as logic.entries returns it can be applied again: its content counts, not the wrapper", async () => {
  const db = await openDb("pglite:memory");
  try {
    await setup(db);
    const eri = connect(async () => db, "Maria");
    await eri.call("type.define", { name: "crate", title: "Crate", fields: [], states: [{ name: "open", title: "Open" }], initial: "open" });
    await eri.call("type.accept", { name: "crate" });
    const read = async () => ((await eri.call("logic.entries", {})) as { entries: { seq: number; kind: string; content: { kind: string } }[] }).entries;
    const before = await read(), last = before.at(-1)!;
    await eri.call("logic.apply", { source: "again", entries: [last] });
    const added = (await read()).slice(before.length);
    for (const e of added) expect(e.content).toEqual(last.content);
  } finally { await db.close(); }
}, 60_000);
