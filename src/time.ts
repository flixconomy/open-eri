/** Today's date in the configured time zone (ERI_TIME_ZONE, default UTC). */

export type TimeEvent = {
  id: string; title: string; trait: string;
  to: string; field?: string;
  after?: string;
  days: number;
  days_from?: string;
  revision?: string;
  state?: string;
};

export const today = (now: number): string => new Date(now).toLocaleDateString("sv-SE", { timeZone: process.env.ERI_TIME_ZONE ?? "UTC" });
