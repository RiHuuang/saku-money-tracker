import { recordConsentReceipt } from "./cloud";

// Consent purposes and the version of the wording the user agreed to. Must match worker/consent.js.
export const CONSENT_VERSIONS = { ai_import: 1, merchant_tidy: 1, ai_budget: 1, notification_reader: 1 } as const;
export type ConsentPurpose = keyof typeof CONSENT_VERSIONS;

// Queue changes for each account and purpose on this device. An automatic retry may
// fill a missing receipt, while a recorded withdrawal requires a fresh choice.
type Choice = { want: "on" | "off"; synced: boolean };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
type Send = (userId: string, purpose: ConsentPurpose, version: number, granted: boolean, ifMissing: boolean) => Promise<unknown>;
const consentRequired = () => Object.assign(new Error("consent_required"), { status: 403 });
export const needsConsent = (error: unknown) => (error as { status?: number })?.status === 403 && (error as Error).message === "consent_required";

export function createConsentStore(storage: () => Storage | undefined, send: Send) {
  const key = (userId: string, purpose: ConsentPurpose) => `saku-consent-receipt-v1-${userId}-${purpose}-${CONSENT_VERSIONS[purpose]}`;
  const volatile = new Map<string, Choice>();
  const lastWrite = new Map<string, Choice>();
  const read = (userId: string, purpose: ConsentPurpose): Choice | null => {
    const id = key(userId, purpose);
    const unsaved = volatile.get(id);
    if (unsaved) return unsaved;
    try {
      const value = storage()?.getItem(id);
      if (!value) return null;
      // Earlier builds of this change stored "sent" for a receipt the server had.
      if (value === "sent") return { want: "on", synced: true };
      const parsed = JSON.parse(value) as Choice;
      return parsed.want === "on" || parsed.want === "off" ? { want: parsed.want, synced: parsed.synced === true } : null;
    } catch { return null; }
  };
  const write = (userId: string, purpose: ConsentPurpose, choice: Choice) => {
    const id = key(userId, purpose);
    lastWrite.set(id, choice);
    volatile.set(id, choice);
    try {
      const disk = storage();
      if (disk) { disk.setItem(id, JSON.stringify(choice)); volatile.delete(id); }
    } catch { /* Keep the current choice in memory if local storage is unavailable. */ }
  };
  const queues = new Map<string, Promise<void>>();

  // Sends the current choice if the server doesn't have it yet. Queued per account and purpose.
  function sync(userId: string, purpose: ConsentPurpose, explicitGrant = false): Promise<void> {
    const id = `${userId}|${purpose}`;
    const run = async () => {
      const choice = read(userId, purpose);
      if (!choice || choice.synced) return;
      const storageKey = key(userId, purpose);
      const startedWith = lastWrite.get(storageKey);
      const granting = choice.want === "on";
      try {
        await send(userId, purpose, CONSENT_VERSIONS[purpose], granting, granting && !explicitGrant);
      } catch (error) {
        // A cached grant cannot override a withdrawal. A fresh tap may already be queued.
        if (granting && !explicitGrant && needsConsent(error) && lastWrite.get(storageKey) === startedWith && read(userId, purpose)) {
          write(userId, purpose, { want: "off", synced: true });
        }
        throw error;
      }
      if (lastWrite.get(storageKey) === startedWith && read(userId, purpose)) write(userId, purpose, { want: choice.want, synced: true });
    };
    const next = (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(run);
    queues.set(id, next);
    const release = () => { if (queues.get(id) === next) queues.delete(id); };
    void next.then(release, release);
    return next;
  }

  function choose(userId: string, purpose: ConsentPurpose, want: "on" | "off", explicitGrant = false) {
    const current = read(userId, purpose);
    if (explicitGrant || current?.want !== want || !current.synced) write(userId, purpose, { want, synced: false });
    return sync(userId, purpose, explicitGrant);
  }

  return {
    // Existing device opt-ins may backfill a missing receipt. Only a fresh tap can replace a withdrawal.
    ensure: (userId: string, purpose: ConsentPurpose) => read(userId, purpose)?.want === "off"
      ? Promise.reject(consentRequired()) : choose(userId, purpose, "on"),
    grant: (userId: string, purpose: ConsentPurpose) => choose(userId, purpose, "on", true),
    withdraw: (userId: string, purpose: ConsentPurpose) => choose(userId, purpose, "off"),
    // The user's latest choice on this phone, whether or not it has reached the server yet.
    isOn: (userId: string, purpose: ConsentPurpose) => read(userId, purpose)?.want === "on",
    // Choices that failed to send (offline) go out again; runs on each app start.
    retry: async (userId: string) => {
      for (const purpose of Object.keys(CONSENT_VERSIONS) as ConsentPurpose[]) await sync(userId, purpose).catch(() => undefined);
    },
    // Account deletion removes the server's receipts, so the phone's record goes too.
    clear: (userId: string) => {
      for (const purpose of Object.keys(CONSENT_VERSIONS) as ConsentPurpose[]) {
        const id = key(userId, purpose);
        lastWrite.delete(id);
        volatile.delete(id);
        try { storage()?.removeItem(id); } catch { /* Nothing stored. */ }
      }
    },
    restore: (userId: string, purpose: ConsentPurpose) => {
      if (read(userId, purpose)?.want !== "on") return Promise.reject(consentRequired());
      write(userId, purpose, { want: "on", synced: false });
      return sync(userId, purpose);
    },
  };
}

const store = createConsentStore(() => (typeof localStorage === "undefined" ? undefined : localStorage), recordConsentReceipt);
export const ensureConsentReceipt = store.ensure;
export const grantConsentReceipt = store.grant;
export const withdrawConsentReceipt = store.withdraw;
export const hasConsentReceipt = store.isOn;
export const retryPendingWithdrawals = store.retry;
export const clearConsentReceipts = store.clear;

export const withConsent = <T>(userId: string, purpose: ConsentPurpose, call: () => Promise<T>, fresh = false) => withConsentFor(store, userId, purpose, call, fresh);
export async function withConsentFor<T>(store: ReturnType<typeof createConsentStore>, userId: string, purpose: ConsentPurpose, call: () => Promise<T>, fresh = false): Promise<T> {
  await (fresh ? store.grant(userId, purpose) : store.ensure(userId, purpose));
  if (!store.isOn(userId, purpose)) throw consentRequired();
  try { return await call(); }
  catch (error) {
    if ((error as { status?: number })?.status !== 403 || (error as Error).message !== "consent_missing") throw error;
    if (!store.isOn(userId, purpose)) throw error;
    await store.restore(userId, purpose);
    if (!store.isOn(userId, purpose)) throw consentRequired();
    return call();
  }
}
