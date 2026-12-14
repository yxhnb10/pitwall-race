const displayForMs = 5_000;

// The public picture follows issuance time, including when a reconnect sees a
// previously published notice or an older relay continues sending it for 12 s.
export function createInvestigationTicker() {
  let current = null;
  let retired = false;
  let issuedAt = -Infinity;
  const recentIds = new Set();
  const visibleAt = now => {
    if (current && now >= current.endsAt) retired = true;
    return retired ? null : current;
  };
  return (frame, now) => {
    const bulletin = frame?.bulletin;
    if (bulletin == null) { retired = true; return null; }
    const { id, text, startedAt, expiresAt, kind } = bulletin;
    const { serverTime, receivedAt } = frame;
    if (kind !== "investigation" || typeof id !== "string" || !id || id.length > 32 ||
      typeof text !== "string" || !text || text.length > 240 ||
      ![startedAt, expiresAt, serverTime, receivedAt, now].every(Number.isFinite) || expiresAt <= startedAt || serverTime < startedAt) return visibleAt(now);
    const projectedEnd = receivedAt + Math.min(displayForMs, Math.min(expiresAt, startedAt + displayForMs) - serverTime);
    if (id === current?.id) {
      // Rebroadcasts and backward clock corrections may shorten this notice.
      // The same steward action can never acquire a fresh five-second window.
      if (projectedEnd < current.endsAt) current = { ...current, endsAt: projectedEnd };
    } else {
      if (startedAt < issuedAt || recentIds.has(id)) return visibleAt(now);
      current = { id, text, endsAt: projectedEnd };
      issuedAt = startedAt;
      retired = false;
      recentIds.add(id);
      if (recentIds.size > 32) recentIds.delete(recentIds.values().next().value);
    }
    return visibleAt(now);
  };
}
