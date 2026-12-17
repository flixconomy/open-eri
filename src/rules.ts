/** Which rules are in effect, read from the log. */
import { type Condition } from "./condition.js";
import { type TimeEvent } from "./time.js";
import { type ConditionEvent, type DefaultSource, type Rule } from "./types.js";
import { perTypeWithFlow } from "./log.js";

type Logged = {
  id: string;
  title: string;
  trait: string;
  view: string;
  actions: string[];
  final: { id: string; title: string };
};

type LoggedLink = { id: string; on: string; action: string };

type LoggedRefinement = { on: string; id: string; title: string; trait: string; condition?: Condition; hint?: string; package?: string };

type LoggedRelation = { id: string; on: string; via: string; to: string; sentence: string };

type LoggedAction = {
  id: string;
  title: string;
  trait: string;
  on: string;
  approval: "nothing" | "human";
  conditions: string[];
  target: { id: string; title: string; fresh?: boolean; state?: string };
  outcomes?: { id: string; title: string; fresh?: boolean; state?: string }[];
  sends?: true;
  inquiry?: Inquiry;
};

type Inquiry = { on: string; fields: InquiryField[] };

type InquiryField = { name: string; title: string; type: "number" | "text"; unit?: string };

type Consequence = { id: string; action: string; leads_to: ConsequenceTarget[] };

type ConsequenceTarget = { id: string; title: string; trait?: string; object?: string; view?: string; state?: string };

type Origin = { proposedBy: string; checkedBy: string; reason: string; source: string; at: string };

export type LogEntry =
  | ({ kind: "created"; event: Logged } & Origin)
  | ({ kind: "link"; link: LoggedLink } & Origin)
  | ({ kind: "action"; action: LoggedAction } & Origin)
  | ({ kind: "refinement"; refinement: LoggedRefinement } & Origin)
  | ({ kind: "relation"; relation: LoggedRelation } & Origin)
  | ({ kind: "time_event"; time_event: TimeEvent } & Origin)
  | ({ kind: "condition_event"; condition_event: ConditionEvent } & Origin)
  | ({ kind: "default"; default: DefaultSource } & Origin)
  | ({ kind: "process_only"; action: string } & Origin)
  | ({ kind: "consequence"; consequence: Consequence } & Origin)
  | { kind: "reverted"; id: string; key?: string; source?: string; by: string; reason: string; at: string }
  | { kind: "rule"; rule: Rule; by: string; reason: string; source: string; at: string }
  | { kind: "rejected"; key: string; title: string; by: string; reason: string; source: string; at: string }
  | { kind: "proposed"; key: string; title: string; occurrence: string; reason: string; by: string; source: string; at: string; anyway?: boolean }
  | { kind: "hint"; key: string; by: string; source: string; at: string };

const codeOf = (e: LogEntry): string | undefined => (e.kind === "created" ? e.event.id : e.kind === "link" ? e.link.id : e.kind === "action" ? e.action.id : e.kind === "relation" ? e.relation.id
  : e.kind === "time_event" ? e.time_event.id : e.kind === "condition_event" ? e.condition_event.id : e.kind === "default" ? e.default.id : e.kind === "refinement" ? `${e.refinement.on}.${e.refinement.id}` : e.kind === "rule" ? e.rule.code : e.kind === "consequence" ? e.consequence.id : e.kind === "process_only" ? `process_only:${e.action}` : undefined);

function inForce(list: LogEntry[]): LogEntry[] {
  const gone = new Set<string>();
  return [...list].reverse().filter((e) => {
    if (e.kind === "reverted") gone.add(e.id);
    const k = codeOf(e);
    return !k || !gone.has(k);
  }).reverse();
}

export function effectiveRules(list: LogEntry[]): Rule[] {
  const per = new Map<string, Rule>();
  for (const e of inForce(list)) if (e.kind === "rule") per.set(e.rule.code, e.rule);
  const trait = perTypeWithFlow(list as unknown as Record<string, unknown>[]);
  return [...per.values()].flatMap((r) => trait(r, "code"));
}
