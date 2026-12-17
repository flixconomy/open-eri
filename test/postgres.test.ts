import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { connect, openDb, setup } from "../src/index.js";

// Runs only where a Postgres server is given, e.g. ERI_TEST_POSTGRES=postgres://postgres:postgres@localhost:5432
const server = process.env.ERI_TEST_POSTGRES;

describe.skipIf(!server)("Postgres", () => {
  it("defines a type and refuses the second of two changes on the same revision", async () => {
    const instance = `test-${randomUUID().slice(0, 8)}`, name = `eri_${instance.replace(/-/g, "_")}`;
    const admin = postgres(`${server}/postgres`, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    try {
      const db = await openDb(`${server}/${name}`, instance);
      try {
        await setup(db);
        await setup(db);
        const eri = connect(async () => db, "Maria");
        await eri.call("type.define", { name: "crate", title: "Crate", fields: [{ name: "color", title: "Color", type: "text" }], states: [{ name: "open", title: "Open" }, { name: "shut", title: "Shut" }], initial: "open" });
        await eri.call("type.accept", { name: "crate" });
        const { object } = (await eri.call("object.create", { type: "crate", values: { color: "red" } })) as { object: { id: string; revision: number } };
        const change = (color: string) => eri.call("object.update", { type: "crate", id: object.id, expected_revision: object.revision, values: { color } });
        const results = await Promise.allSettled([change("blue"), change("green")]);
        expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      } finally { await db.close(); }
    } finally { await admin.unsafe(`DROP DATABASE ${name}`); await admin.end(); }
  }, 60_000);
});
