import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const validSubject = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
export const validCarNumber = value => typeof value === "string" && /^\d{1,3}$/.test(value) && Number(value) !== 1 && Number(value) !== 17;

export function createDriverNumbers(file = null) {
  if (file && !existsSync(file)) writeFileSync(file, '{}\n', { flag: 'wx', mode: 0o600 });
  const raw = file ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid driver-number file");
  const accounts = new Map(Object.entries(raw)), owners = new Map();
  for (const [subject, number] of accounts) {
    if (!validSubject(subject) || !validCarNumber(number) || owners.has(number)) throw Error("Invalid persistent driver number");
    owners.set(number, subject);
  }
  const get = subject => accounts.get(subject) ?? null;
  const taken = () => [...owners.keys()].sort((a, b) => Number(a) - Number(b) || a.length - b.length);

  function claim(subject, number) {
    if (!validSubject(subject) || !validCarNumber(number)) return { status: 400, error: "请选择 0–999 内的车号，1 和 17 保留。" };
    const assigned = get(subject);
    if (assigned !== null) return assigned === number
      ? { status: 200 } : { status: 409, error: "你的车号已经绑定。" };
    if (owners.has(number)) return { status: 409, error: "这个车号已经被选了，请换一个。" };
    // Serialize the commit within the one race service process, before exposing it to WebSockets.
    if (file) {
      const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      const next = Object.fromEntries(accounts);
      next[subject] = number;
      writeFileSync(temp, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, file);
    }
    accounts.set(subject, number);
    owners.set(number, subject);
    return { status: 200 };
  }
  return { claim, get, taken };
}
