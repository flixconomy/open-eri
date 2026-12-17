import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { effectiveLinksFrom, perTypeWithFlow } from "../src/log.js";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { connect } from "../src/engine.js";

const type = (name: string, flow?: string) => ({ kind: "object_type", object_type: { name, title: name, fields: [], states: [], ...(flow ? { flow } : {}) } });

const flow = (name: string) => ({ kind: "flow", flow: { name, title: name, states: [{ name: "draft", title: "Draft" }], initial: "draft" } });

const link = (on: string, action: string, id = `${on}>${action}`) => ({ kind: "link", link: { id, on, action } });

describe("Rules and links on a flow", () => {
  it("a link on a flow applies to each type with this flow, under the type's name; an unrelated action stays, a name that is a type stays", () => {
    const logic = [flow("document"), flow("intent"), type("offer", "document"), type("invoice", "document"), type("delivery", "document"), type("intent", "intent"), type("customer")];
    const z = effectiveLinksFrom([...logic, link("document.draft", "document.released"), link("document.released", "delivery.create"), link("intent.recognized", "intent.done"), link("customer.active", "customer.inactive")]);
    expect(z.map((x) => `${String(x.on)}>${String(x.action)}`)).toEqual([
      "offer.draft>offer.released", "invoice.draft>invoice.released", "delivery.draft>delivery.released",
      "offer.released>delivery.create", "invoice.released>delivery.create", "delivery.released>delivery.create",
      "intent.recognized>intent.done", "customer.active>customer.inactive"]);
    expect(z[0]!.id).toBe("document.draft>document.released@offer");
    expect(effectiveLinksFrom([type("customer"), link("document.draft", "document.released")]).map((x) => x.on)).toEqual(["document.draft"]);
  });
  it("a rule on a flow applies per type: actions, on and the object of the condition; the message stays", () => {
    const fold = perTypeWithFlow([flow("document"), type("offer", "document"), type("invoice", "document")]);
    const rule = { code: "locked", message: "A finalized document does not change any more.", origin: "Maria", actions: ["document.updated"], on: "document.released",
      condition: { type: "not", part: { type: "field", object: "document", field: "state", is: "equals", value: "released" } } };
    const per = fold(rule, "code");
    expect(per.map((r) => [r.code, r.actions[0], r.on, (r.condition.part as { object: string }).object])).toEqual([["locked@offer", "offer.updated", "offer.released", "offer"], ["locked@invoice", "invoice.updated", "invoice.released", "invoice"]]);
    expect(per.every((r) => r.message === rule.message)).toBe(true);
  });
});

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

describe("Applying rules on a flow", () => {
  it("checked for each type that uses the flow: fine if it is fine for every one; otherwise a sentence with the type", async () => {
    const z = connect(async () => db, "Erika");
    await z.call("flow.define", { name: "document", title: "Document", states: [{ name: "draft", title: "Draft" }, { name: "released", title: "Released" }], initial: "draft" });
    await z.call("type.define", { name: "offer", title: "Offer", fields: [{ name: "ref_no", title: "Reference", type: "text" }], flow: "document" });
    await z.call("type.accept", { name: "offer" });
    await z.call("type.define", { name: "invoice", title: "Invoice", fields: [], flow: "document" });
    await z.call("type.accept", { name: "invoice" });
    const rule = (field: string) => ({ kind: "rule", by: "maria", reason: "g", source: "test", at: "2026-12-17T00:00:00Z",
      rule: { code: `r-${field}`, message: "Sentence", origin: "Maria", actions: ["document.released"], condition: { type: "field", object: "document", field, is: "set" } } });
    expect(await z.call("logic.apply", { source: "test", entries: [rule("state")] })).toMatchObject({ fresh: 1 });
    await expect(z.call("logic.apply", { source: "test", entries: [rule("ref_no")] })).rejects.toMatchObject({ message: expect.stringMatching(/ref_no.*on invoice/) });
  });
});
