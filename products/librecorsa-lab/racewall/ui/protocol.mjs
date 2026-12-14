export const radio = Object.freeze({
  box: { label: "本圈进站", detail: "注意限速" },
  stay: { label: "留在赛道", detail: "本圈不停" },
  save: { label: "管理轮胎", detail: "留意胎温" },
  push: { label: "可以推进", detail: "留意赛道边界" },
});
export const states = Object.freeze({ sent: "等车手接收", delivered: "车手已收到", confirmed: "车手已确认", expired: "未确认 · 已结束", replaced: "被新指令替换" });
export const roomPath = "/api/racewall";
const seat = /^([\w-]{14})\.([\w-]{32})$/;
export function parseInvite(input, origin, extension = false) {
  const asToken = seat.exec(input.trim().replace(/^#/, ""));
  if (asToken && !extension) return { origin, id: asToken[1], key: asToken[2] };
  const url = new URL(input.trim());
  const parts = seat.exec(url.hash.slice(1));
  const permitted = extension
    ? url.origin === "https://race.pitwallf1.tech" || (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))
    : url.origin === origin;
  if (url.pathname !== "/engineer/" || url.search || url.username || url.password || !permitted || !parts) throw Error("请粘贴车手从游戏发来的工程台邀请。");
  return { origin: url.origin, id: parts[1], key: parts[2] };
}
export async function exchange(origin, action, { id, key, data, method = data === undefined ? "GET" : "POST", signal, keepalive = false, withMap = true } = {}) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 3200);
  try {
    const response = await fetch(origin + roomPath + action + (id ? "?id=" + encodeURIComponent(id) + (withMap ? "" : "&map=0") : ""), {
      method, signal: ctrl.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", keepalive,
      headers: { ...(key && { Authorization: "Bearer " + key }), ...(data !== undefined && { "Content-Type": "application/json" }) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const b = await response.json().catch(() => null);
    if (!response.ok || !b) throw Object.assign(Error(b?.error || "工程台暂时无法连通。"), { status: response.status });
    return b;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
