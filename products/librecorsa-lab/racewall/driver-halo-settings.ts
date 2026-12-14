const key = "pitwall.driver.halo-hud";
const updates = new Set<() => void>();
function read() {
  if (typeof window === "undefined") return true;
  try { return localStorage.getItem(key) !== "off"; } catch { return true; }
}
let enabled = read();
export const readDriverHalo = () => enabled;
export const defaultDriverHalo = () => true;
export const supportsDriverHalo = (vehicle: string) => ["lc26", "lc25", "f12026-car", "f12025-car"].includes(vehicle);
function update(value: boolean) {
  if (value === enabled) return;
  enabled = value;
  for (const notify of updates) notify();
}
export function subscribeDriverHalo(notify: () => void) {
  updates.add(notify);
  return () => { updates.delete(notify); };
}
export function setDriverHalo(enabled: boolean) {
  update(enabled);
  try { localStorage.setItem(key, enabled ? "on" : "off"); } catch { /* Keep the current page preference. */ }
}
if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (event.key === key || event.key === null) update(read());
});
