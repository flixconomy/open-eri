# ERI Shell

**A logic engine for ERP. People and AI work by the same rules.**

ERI Shell holds the logic of an ERP: objects, states and rules, described as data. It tells everyone who works with it which steps are possible right now, and why a step is not. It makes no difference whether a person or an AI agent is asking.

Build it into an existing ERP to make its processes ready for AI, or use it as the core of your own AI ERP.

ERI Shell draws on experience from an ERP that a company works with every day. We are releasing it as open source piece by piece, starting with the engine.

```
Agent (AI)      marks it as diagnosed  -> stopped: A repair counts as diagnosed only once the diagnosis is written down
Agent (AI)      writes the diagnosis   -> diagnosed
Maria (person)  repairs it             -> fixed
Maria (person)  hands it back          -> stopped: A device goes back to its owner only once it is paid
```

## Why

Giving an AI agent access to a business system usually means trusting a prompt. ERI Shell puts the rules into the engine instead. The agent chooses freely among the steps the rules allow. When a rule stops it, it gets a sentence it can act on.

## Try it

You need Node.js 22. A database is built in, and the example runs without a model or an API key.

```
git clone https://github.com/flixconomy/open-eri.git
cd open-eri
npm install
npm run example
```

The example builds a repair shop from one object type, four states and two rules. Then a person and a scripted agent work on the same repair. Both files are short: [the repair shop](examples/repair-shop/repair-shop.jsonl) and [the script that plays it](examples/repair-shop/run.ts).

## How it works

- An **object** has fields and states, such as a repair or an order.
- Reaching a state is an **event**. An event links to the **actions** that are possible next.
- A **rule** is a condition on an action, with the sentence people and agents see when it stops them.
- Every change is recorded with its author and can be traced. Nothing is overwritten. Changes to the process itself can be reverted.

Every command goes through one function:

```ts
import { connect, openDb, setup } from "eri-shell";

const db = await openDb("pglite:./data");
await setup(db);

const eri = connect(async () => db, "Maria");
await eri.call("object.create", { type: "repair", values: { device: "Espresso machine" } });
```

`await eri.tools()` returns all commands with a description and a JSON schema for their input, ready to hand to a model as tools.

| Command | What it does |
|---|---|
| `type.define`, `type.accept`, `type.list` | describe a type of object; it takes effect once accepted |
| `flow.define` | share states between several types |
| `object.create`, `object.update`, `object.batch` | work on objects, one at a time or several at once |
| `object.get`, `object.list`, `object.check` | read objects and ask which steps are possible |
| `logic.apply`, `logic.entries`, `logic.link`, `logic.revert` | add, read, link and revert rules |
| `logic.settings.*`, `logic.package.*` | settings and packages |

## Database

`pglite:memory` and `pglite:<folder>` need no server. For Postgres, pass an address and name the instance in `ERI_INSTANCE`. The database has to be called `eri_<instance>`, so one instance never ends up in the data of another.

Dates such as "today" follow `ERI_TIME_ZONE` and default to UTC.

## What is open and what is not

ERI Shell is licensed under Apache 2.0 and works on its own, without a time limit. We are building a user interface, ready-made process packages and hosted models on top of it. Those are separate products, not part of this repository and not needed to use it.

## Status

Early. Names and interfaces will change. The repository contains the engine; it does not yet connect to a model by itself.

Questions and ideas are welcome in the issues. See [CONTRIBUTING](CONTRIBUTING.md) and [SECURITY](SECURITY.md).
