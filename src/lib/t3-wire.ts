/** Shared strict T3 wire predicates; presentation screening remains separate. */
export const T3_SESSION_SCOPES: readonly string[] = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:configure",
  "review:write",
  "relay:read",
  "relay:write",
  "access:read",
  "access:write",
];

export const t3WireText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

export const t3WireTimestamp = (value: unknown): value is string => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)
  )
    return false;
  const time = Date.parse(value);
  return (
    Number.isFinite(time) &&
    new Date(time).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"))
  );
};

/** Protocol 2 permissions override legacy scopes, even when explicitly empty. */
export function grantsT3Access(session: Record<string, unknown>, operate: boolean): boolean {
  if (
    !Array.isArray(session.scopes) ||
    !session.scopes.every((scope) => typeof scope === "string" && T3_SESSION_SCOPES.includes(scope))
  )
    return false;
  const grants = Object.hasOwn(session, "permissions") ? session.permissions : session.scopes;
  return (
    Array.isArray(grants) &&
    grants.every(t3WireText) &&
    grants.includes("orchestration:read") &&
    (!operate || grants.includes("orchestration:operate"))
  );
}
