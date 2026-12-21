import type { CaptureStatus } from "./notificationCapture";

export type CaptureHealth = { state: "off" | "on" | "check"; lastCapturedAt: number; quietDays: number };

const DAY = 86_400_000;

// Three states for the bank-notification reader (master plan 2.4). "check" means the phone stopped Saku or is
// holding it back; it never fires for quiet days, a missing battery exemption, or exits the user caused.
export function captureHealth(status: CaptureStatus, now = Date.now()): CaptureHealth {
  const configured = !status.paused && status.apps.some((app) => app.account);
  const lastCapturedAt = status.lastCapturedAt || 0;
  const quietDays = lastCapturedAt ? Math.floor((now - lastCapturedAt) / DAY) : 0;
  const held = !!status.backgroundRestricted || !!status.standbyRestricted;
  // One UI Deep sleeping can revoke an existing listener grant while restricting the app.
  // Only a previously enabled, still-configured reader with a current OEM restriction needs recovery.
  const samsungRevokedWhileRestricted = status.brand === "samsung" && status.everGranted && held;
  if (!configured || (!status.granted && !samsungRevokedWhileRestricted)) return { state: "off", lastCapturedAt, quietDays };
  const connectedAt = status.connectedAt || 0, disconnectedAt = status.disconnectedAt || 0;
  // Not bound 5 seconds after the last drop (the rebind runs on every app start).
  const unbound = disconnectedAt > connectedAt && now - disconnectedAt > 5_000;
  // A kill the system already recovered from (a later connect) doesn't count.
  const killed = (status.systemKillAt || 0) > connectedAt;
  return { state: unbound || killed || held ? "check" : "on", lastCapturedAt, quietDays };
}

// The proactive "Keep running" row shows only where phones are known to stop listeners.
export const showKeepRunning = (status: CaptureStatus) => status.brand === "samsung" || status.brand === "xiaomi";

export type KeepRunningStep = "autostart" | "battery" | "sleep";
// One UI 7 excludes exempt apps from the Never auto sleeping picker, but retains
// existing membership when Unrestricted is selected afterward.
export function keepRunningSteps(status: CaptureStatus, sleepConfirmed: boolean): KeepRunningStep[] {
  if (status.brand === "xiaomi" || (status.needsAutostart && status.brand !== "samsung")) return ["autostart"];
  if (status.brand !== "samsung") return [];
  return [
    ...(status.sleepListAvailable && !status.batteryExempt && !sleepConfirmed ? ["sleep" as const] : []),
    ...(status.batteryExempt ? [] : ["battery" as const]),
  ];
}
