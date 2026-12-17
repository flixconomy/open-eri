/** Shared types. */
import { type Condition } from "./condition.js";

export type DefaultSource = {
  id: string;
  action: string; field: string;
  from: SumSource;
};

type SumSource = { type: "sum"; resource: string; quantity: string;
   unit?: string;
  per: { link_ref: string; type: string; field: string; unit?: string } };

export type ConditionEvent = {
  id: string; title: string; trait: string;
  to: string;
  condition: Condition;
  revision?: string;
  open?: boolean;
  closes?: boolean;
  level?: "information" | "asking" | "strict";
  reason?: string;
};

type Ref = { type: string; id: string };

type Reference = Ref & { title: string; revision?: string };

export type Resource = Ref & { title: string; values: Record<string, unknown>; revision?: string; parts?: Resource[];
  references?: { predecessor: Reference[]; successor: Reference[] }; origin?: string };

export type Rule = {
  code: string;
  message: string;
  origin: string;
  actions: string[];
  on?: string;
  procures?: string;
  condition: Condition;
};

export type Occurrence = {
  id: string;
  event: string;
  title: string;
  caseId: string;
  resource?: Ref;
  at: string;
  open: boolean;
  details: Record<string, unknown>;
  through?: string;
  who?: string;
};

type Level = "document" | "customer" | "product" | "division" | "company";

type Place = {
  level: Level;
  resource: string;
  field: string;
  if?: { is: string | number | boolean; then: string | number | boolean };
};

export type Setting = {
  code: string;
  title: string;
  digits: Place[];
  default?: string | number | boolean;
  origin?: string;
};

export type Effective = { value: string | number | boolean; level: Level; basis: string };
