# ERI Shell

**A logic engine for ERP. People and AI work by the same rules.**

ERI Shell holds the logic of an ERP: objects, states and rules, described as data. It tells everyone who works with it which steps are possible right now, and why a step is not. It makes no difference whether a person or an AI agent is asking.

Build it into an existing ERP to make its processes ready for AI, or use it as the core of your own AI ERP.

ERI Shell draws on experience from an ERP that a company works with every day. We are releasing it as open source piece by piece, starting with the engine.

```
Maria (person)  takes an order for 10 pumps  -> confirmed
Agent (AI)      ships the order              -> stopped: An order ships only when enough is in stock (stock = 4, quantity = 10)
Agent (AI)      sends the invoice            -> stopped: An invoice goes out only once the order has shipped
Maria (person)  receives 10 pumps            -> 14 in stock
Agent (AI)      ships the order              -> shipped, 4 pumps left
Agent (AI)      sends the invoice            -> sent
```

## Why

An ERP was built for people who know the process. An AI agent does not know it, and a prompt is a weak place to keep the rules of a company. ERI Shell puts them into the engine. The agent chooses freely among the steps the rules allow. When a rule stops it, it gets a sentence it can act on.

Think of an agent harness, but for ERP logic instead of code. You bring the model.

## What you can build

- **Make an existing ERP ready for AI.** Describe a process, let the engine decide which steps are possible, and give your agent its commands as tools. Your ERP keeps its screens.
- **Build your own AI ERP.** Start with articles, orders and invoices, or with whatever your business runs on. New types, states and rules are data, so they need no migration and no release.

## Try it

You need Node.js 22. A database is built in, and the example runs without a model or an API key.

```
git clone https://github.com/flixconomy/open-eri.git
cd open-eri
npm install
npm run example
```

The example is a small ERP with articles, orders, invoices and two rules. A person and a scripted agent take an order from stock to invoice. Both files are short: [the ERP](examples/order-to-invoice/order-to-invoice.jsonl) and [the script that plays it](examples/order-to-invoice/run.ts).

## How it works

- An **object** has fields and states, such as an order or an invoice.
- Reaching a state is an **event**. An event links to the **actions** that are possible next.
- A **rule** is a condition on an action, with the sentence people and agents see when it stops them.
- Every change is recorded with its author and can be traced. Nothing is overwritten. Changes to the process itself can be reverted.

Every command goes through one function:

```ts
import { connect, openDb, setup } from "eri-shell";

const db = await openDb("pglite:./data");
await setup(db);

const eri = connect(async () => db, "Maria");
await eri.call("object.create", { type: "order", values: { customer: "Miller Ltd", article: "article-1", quantity: 10 } });

// Ask before acting: is this step possible, and if not, why?
await eri.call("object.check", { type: "order", id: "order-1", changes: ["shipped"] });
```

This assumes the types from the example. The package is not on npm yet; inside the repository, import from `./src/index.js`.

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

| Part | Where it stands |
|---|---|
| Engine: types, states, rules, history, packages | Open source under Apache 2.0, in this repository, without a time limit |
| Further parts of the shell, such as the simulation environment and interfaces like MCP | Not released yet; we publish the shell piece by piece |
| User interface and ready-made process packages | Separate commercial products, not needed to use the engine |

## Status

Early. Names and interfaces will change. The repository contains the engine; it does not yet connect to a model by itself.

Questions and ideas are welcome in the issues. See [CONTRIBUTING](CONTRIBUTING.md) and [SECURITY](SECURITY.md).
