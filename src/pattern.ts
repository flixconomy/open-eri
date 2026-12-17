/** Matches an action against a name or a prefix.*. */

export const matchesPattern = (m: string, id: string) => (m.endsWith(".*") ? id.startsWith(m.slice(0, -1)) : m === id);
