import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db.js";
import { setup } from "../src/schema.js";
import { connect } from "../src/engine.js";

let empty: Db;

let db: Db;

beforeAll(async () => { empty = await openDb("pglite:memory"); await setup(empty); }, 60_000);

beforeEach(async () => { await empty.query("DROP SCHEMA public CASCADE"); await empty.query("CREATE SCHEMA public"); await setup(empty); db = { ...empty, close: async () => {} }; });

afterAll(async () => { await empty.close(); });

type Cached = { type: { fields: { name: string }[] }; object: { values: Record<string, unknown>; revision: number } };

const EIG = {
  screw: [{ name: "length", title: "Length", type: "number", unit: "mm" }, { name: "strength", title: "Strength_class", type: "text" }],
  nut: [{ name: "thread", title: "Thread", type: "text" }],
} as const;

const WERT: Record<string, unknown> = { length: 40, strength: "8.8", thread: "M8" };

async function prepare() {
  const z = connect(async () => db, "Maria");
  for (const [name, fields] of Object.entries(EIG)) await z.call("properties.define", { name, title: name, fields });
  for (const type of ["part", "piece_item"]) {
    await z.call("type.define", { name: type, title: type, fields: [{ name: "label", title: "Label", type: "text" }, { name: "dna", title: "Properties", type: "properties", choosable: ["screw", "nut"] }], states: [] });
    await z.call("type.accept", { name: type });
  }
  return z;
}

const fieldsOf = (choice: string[]) => choice.flatMap((n) => EIG[n as keyof typeof EIG].map((f) => f.name));

const readFrom = async (z: ReturnType<typeof connect>, type: string, id: string) => (await z.call("object.get", { type, id })) as Cached;

describe("Properties (DNA) on an object", () => {
  it("per choice and per type: the fields of the type plus those of the chosen properties are read; the check refuses other fields", async () => {
    const z = await prepare();
    for (const type of ["part", "piece_item"]) for (const choice of [[], ["screw"], ["nut"], ["screw", "nut"]]) {
      const values = Object.fromEntries(fieldsOf(choice).map((n) => [n, WERT[n]]));
      const o = (await z.call("object.create", { type, values: { label: choice.join("+") || "nichts", dna: choice, ...values } })) as { object: { id: string } };
      const g = await readFrom(z, type, o.object.id);
      expect(g.type.fields.map((f) => f.name)).toEqual(["label", "dna", ...fieldsOf(choice)]);
      expect(g.object.values).toMatchObject(values);
      for (const foreign of fieldsOf(["screw", "nut"]).filter((n) => !fieldsOf(choice).includes(n))) {
        await expect(z.call("object.create", { type, values: { dna: choice, [foreign]: WERT[foreign] } })).rejects.toMatchObject({ message: expect.stringContaining(`no field ${foreign}`) });
        await expect(z.call("object.update", { type, id: o.object.id, expected_revision: g.object.revision, values: { [foreign]: WERT[foreign] } })).rejects.toMatchObject({ message: expect.stringContaining(`no field ${foreign}`) });
      }
    }
    const list = (await z.call("object.list", { type: "part" })) as { objects: { values: Record<string, unknown> }[] };
    expect(list.objects.at(-1)!.values).toMatchObject({ length: 40, thread: "M8" });
  });
  it("changing properties: filled fields of the dropped ones are refused, with names; null in the same call works; afterwards they are not read any more", async () => {
    const z = await prepare();
    const o = (await z.call("object.create", { type: "part", values: { dna: ["screw"], length: 40, strength: "8.8" } })) as { object: { id: string; revision: number } };
    await expect(z.call("object.update", { type: "part", id: o.object.id, expected_revision: o.object.revision, values: { dna: ["nut"], thread: "M8" } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/still hold values would be dropped: length, strength; set them to null in the same call/) });
    await expect(z.call("object.update", { type: "part", id: o.object.id, expected_revision: o.object.revision, values: { dna: ["nut"], length: null } }))
      .rejects.toMatchObject({ message: expect.stringMatching(/still hold values would be dropped: strength;/) });
    await z.call("object.update", { type: "part", id: o.object.id, expected_revision: o.object.revision, values: { dna: ["nut"], thread: "M8", length: null, strength: null } });
    const g = await readFrom(z, "part", o.object.id);
    expect(g.type.fields.map((f) => f.name)).toEqual(["label", "dna", "thread"]);
    expect(Object.keys(g.object.values).sort()).toEqual(["dna", "thread"]);
    await z.call("object.update", { type: "part", id: o.object.id, expected_revision: g.object.revision, values: { dna: [], thread: null } });
    expect((await readFrom(z, "part", o.object.id)).type.fields.map((f) => f.name)).toEqual(["label", "dna"]);
  });
  it("refusals: unknown properties, duplicate field name, no list, required field of a property, wrong field types of the definition", async () => {
    const z = await prepare();
    await expect(z.call("object.create", { type: "part", values: { dna: ["shaft"] } })).rejects.toMatchObject({ message: expect.stringContaining("The properties shaft does not exist") });
    await expect(z.call("object.create", { type: "part", values: { dna: "screw" } })).rejects.toMatchObject({ message: expect.stringContaining("a list of names") });
    await expect(z.call("object.create", { type: "part", values: { dna: ["screw", "screw"] } })).rejects.toMatchObject({ message: expect.stringContaining("each once") });
    const part = (choosable: string[]) => ({ name: "part", title: "part", fields: [{ name: "label", title: "Label", type: "text" }, { name: "dna", title: "Properties", type: "properties", choosable }], states: [] });
    await z.call("properties.define", { name: "named", title: "Named", fields: [{ name: "label", title: "Label", type: "text" }] });
    await expect(z.call("type.define", part(["screw", "named"]))).rejects.toMatchObject({ message: expect.stringContaining("The field label of the properties named already exists on the type part") });
    await z.call("properties.define", { name: "threaded_part", title: "Threaded_part", fields: [{ name: "thread", title: "Thread", type: "text", required: true }] });
    await expect(z.call("object.create", { type: "part", values: { dna: ["threaded_part"] } })).rejects.toMatchObject({ message: expect.stringContaining("Properties does not allow threaded_part; choosable are screw, nut") });
    await expect(z.call("type.define", { ...part([]), fields: [{ name: "dna", title: "E", type: "properties" }] })).rejects.toMatchObject({ message: expect.stringContaining("choosable names the properties") });
    await expect(z.call("type.define", part(["shaft"]))).rejects.toMatchObject({ message: expect.stringContaining("The properties shaft does not exist") });
    await z.call("type.define", part(["screw", "nut", "threaded_part"]));
    await z.call("type.accept", { name: "part" });
    await expect(z.call("object.create", { type: "part", values: { dna: ["nut", "threaded_part"] } })).rejects.toMatchObject({ message: expect.stringContaining("already exists on the properties nut") });
    await expect(z.call("object.create", { type: "part", values: { dna: ["threaded_part"] } })).rejects.toMatchObject({ message: expect.stringContaining("Thread is required") });
    for (const f of [{ name: "x", title: "X", type: "computed", formula: {} }, { name: "x", title: "X", type: "properties" }, { name: "x", title: "X", type: "text", default: { value: "a" } }])
      await expect(z.call("properties.define", { name: "wrong", title: "Wrong", fields: [f] })).rejects.toThrow();
    await expect(z.call("properties.define", { name: "empty", title: "Empty", fields: [] })).rejects.toMatchObject({ message: expect.stringContaining("at least one field") });
    await expect(z.call("type.define", { name: "properties", title: "E", fields: [], states: [] })).rejects.toMatchObject({ message: expect.stringContaining("commands or nodes of the shell") });
  });
  it("a rule can name the fields of the properties the type allows, no others", async () => {
    const z = await prepare();
    const rule = (field: string) => ({ kind: "rule", rule: { code: `r-${field}`, message: "Only with a value", origin: "Trial", actions: ["part.updated"], condition: { type: "field", object: "part", field, is: "set" } } });
    await z.call("logic.apply", { source: "test", entries: [rule("strength")] });
    await z.call("properties.define", { name: "shaft", title: "Shaft", fields: [{ name: "diameter", title: "Diameter", type: "number" }] });
    await expect(z.call("logic.apply", { source: "test", entries: [rule("diameter")] })).rejects.toThrow(/diameter/);
  });
  it("a reference points to a type that exists: refused the same way on a type and on properties, with the same message", async () => {
    const z = await prepare();
    const reference = (to: string) => [{ name: "link_ref", title: "Reference", type: "reference", to }];
    const messageOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (f) { return (f as Error).message; } };
    for (const to of ["unicorn", "spec", "part"]) {
      const on = await messageOf(z.call("type.define", { name: "check_type", title: "P", fields: reference(to), states: [] }));
      const props = await messageOf(z.call("properties.define", { name: "check_props", title: "P", fields: reference(to) }));
      expect(props).toBe(on);
      if (to === "part") expect(on).toBeNull(); else expect(on).toContain(`The type ${to} does not exist`);
    }
    await z.call("type.define", { name: "spec", title: "Spec", fields: [{ name: "ref_no", title: "Reference", type: "text", required: true }], states: [] });
    await z.call("type.accept", { name: "spec" });
    await z.call("properties.define", { name: "spec_part", title: "Spec_part", fields: reference("spec") });
  });
  it("a reference with a text instead of the code: the refusal names the code, the first matches or how to create one; the same for every reference", async () => {
    const z = await prepare();
    await z.call("type.define", { name: "spec", title: "Spec", fields: [{ name: "ref_no", title: "Reference", type: "text", required: true }, { name: "label", title: "Label", type: "text" }], states: [], title_fields: ["ref_no", "label"] });
    await z.call("type.accept", { name: "spec" });
    const fresh = async (ref_no: string, label: string) => ((await z.call("object.create", { type: "spec", values: { ref_no, label } })) as { object: { id: string } }).object.id;
    const din912 = await fresh("DIN 912", "Socket head screw");
    await fresh("DIN 934", "Hex nut");
    await fresh("DIN 934", "Hex nut, old");
    await z.call("properties.define", { name: "spec_part", title: "Spec_part", fields: [{ name: "spec", title: "Spec", type: "reference", to: "spec" }] });
    await z.call("type.define", { name: "pos", title: "Pos", fields: [{ name: "template", title: "Template", type: "reference", to: "spec" }, { name: "dna", title: "Properties", type: "properties", choosable: ["spec_part"] }], states: [] });
    await z.call("type.accept", { name: "pos" });
    const messageOf = async (values: Record<string, unknown>) => { try { await z.call("object.create", { type: "pos", values }); return ""; } catch (f) { return (f as Error).message; } };
    for (const field of [(w: string) => ({ template: w }), (w: string) => ({ dna: ["spec_part"], spec: w })]) {
      expect(await messageOf(field("din 912"))).toContain(`You probably mean ${din912} ("DIN 912 Socket head screw"): set the code ${din912}.`);
      expect(await messageOf(field("DIN 912 Socket head screw"))).toContain(`set the code ${din912}.`);
      expect(await messageOf(field("DIN 934"))).toMatch(/matches 2 objects spec, e.g. .*; set the code of the one you mean/);
      expect(await messageOf(field("DIN 4711"))).toContain("No object spec matches \"DIN 4711\" by its title");
      expect(await messageOf(field(din912))).toBe("");
    }
  });
  it("a new version replaces the previous one and names dropped fields; type.list names the properties", async () => {
    const z = await prepare();
    const r = (await z.call("properties.define", { name: "screw", title: "Screw", fields: [EIG.screw[0]] })) as { replaces: boolean; dropped?: { fields: string[] } };
    expect(r).toMatchObject({ replaces: true, dropped: { fields: ["strength"] } });
    const a = (await z.call("type.list", {})) as { properties: { name: string; fields: { name: string }[] }[] };
    expect(a.properties.map((e) => [e.name, e.fields.map((f) => f.name)])).toEqual([["screw", ["length"]], ["nut", ["thread"]]]);
  });
});
