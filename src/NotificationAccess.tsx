import { t } from "./i18n";
import { useEffect, useRef, useState } from "react";
import { App as NativeApp } from "@capacitor/app";
import { BellRing, Pause, Play, Settings } from "lucide-react";
import type { Data } from "./domain";
import { notificationCapture, type CaptureStatus } from "./notificationCapture";
import { ensureConsentReceipt, grantConsentReceipt, hasConsentReceipt, retryPendingWithdrawals, withdrawConsentReceipt } from "./consent";
import { ChoiceField, SettingsCard } from "./components";
import { captureHealth, keepRunningSteps, showKeepRunning } from "./captureHealth";
import { accountForBank, bankOfAccount } from "../worker/banks.js";

const SLEEP_DONE_KEY = "saku-never-sleeping-confirmed-v1";
const ago = (at: number, now = Date.now()) => {
  const minutes = Math.max(1, Math.round((now - at) / 60_000));
  return minutes < 60 ? t("minutesAgo", { count: minutes }) : minutes < 48 * 60 ? t("hoursAgo", { count: Math.round(minutes / 60) }) : t("daysAgoShort", { count: Math.round(minutes / 1440) });
};

export default function NotificationAccess({ data, userId, notify, initialStatus }: { data: Data; userId?: string; notify: (message: string) => void; initialStatus?: CaptureStatus | null }) {
  const [status, setStatus] = useState<CaptureStatus | null>(initialStatus ?? null), [busy, setBusy] = useState(false);
  const [cleaningChoice, setCleaningChoice] = useState<{ owner: string; enabled: boolean } | null>(null);
  const cleaning = !!userId && (cleaningChoice?.owner === userId ? cleaningChoice.enabled : hasConsentReceipt(userId, "merchant_tidy"));
  // Set once the user has been sent to Android's settings, so the restricted-settings line shows only after a failed try.
  const [askedAccess, setAskedAccess] = useState(false);
  // Refs, because refresh also runs from the resume listener registered on mount: it must see the current user,
  // and know a "Turn on" is waiting for Android's toggle so it doesn't withdraw the receipt that tap just sent.
  const userRef = useRef(userId), awaitingAccess = useRef(false);
  // Android can't tell whether Saku is in Samsung's Never sleeping apps, so that step ends with the user's Done.
  const [sleepOpened, setSleepOpened] = useState(false), [sleepConfirmed, setSleepConfirmed] = useState(() => { try { return localStorage.getItem(SLEEP_DONE_KEY) === "1"; } catch { return false; } });
  userRef.current = userId;
  const refresh = () => notificationCapture.status().then((next) => {
    setStatus(next);
    // A cleared inbox is told once, never silently.
    if (next.inboxResetAt) { notify(t("inboxResetNotice")); void notificationCapture.acknowledgeReset().catch(() => {}); }
    // The receipt follows the reader, whenever Settings next looks: recorded while it reads, withdrawn once it
    // stops (access revoked in Android, even while Saku was closed, or the last app unticked), but not while a
    // first "Turn on" still waits for Android's toggle. Failed withdrawals retry on the next start.
    const owner = userRef.current, readingNow = next.granted && next.apps.some((app) => app.account);
    if (readingNow) awaitingAccess.current = false;
    const stopped = !readingNow && !awaitingAccess.current && (next.everGranted || !next.apps.some((app) => app.account));
    // ensure is free once the server has the choice, and re-sends it if an earlier send failed (offline).
    if (owner && readingNow) void ensureConsentReceipt(owner, "notification_reader").catch(() => { /* Next check. */ });
    else if (owner && stopped && hasConsentReceipt(owner, "notification_reader")) void withdrawConsentReceipt(owner, "notification_reader").catch(() => { /* Next check. */ });
    if (owner) void retryPendingWithdrawals(owner).then(() => {
      if (userRef.current === owner) setCleaningChoice({ owner, enabled: hasConsentReceipt(owner, "merchant_tidy") });
    });
  }).catch(() => notify(t("notificationStatusUnavailable")));
  useEffect(() => {
    void refresh();
    // Access is granted or revoked in system settings, so re-read whenever Saku comes back.
    const listener = NativeApp.addListener("appStateChange", ({ isActive }) => { if (isActive) void refresh(); });
    return () => { void listener.then((handle) => handle.remove()); };
  }, []);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try { await action(); await refresh(); }
    catch (error) { notify(error instanceof Error ? error.message : t("changeNotSaved")); }
    finally { setBusy(false); }
  }
  // Android Go phones can't grant notification access, so the card would be a dead end.
  if (!status || status.lowRam) return null;
  const enabled = status.apps.filter((app) => app.account);
  const reading = status.granted && enabled.length > 0;
  const health = captureHealth(status);
  const restrictedHelp = !status.granted && askedAccess && status.directBuild && (status.sdk ?? 0) >= 33;
  const accountFor = (suggested: string) => {
    const exact = data.accounts.find((name) => name.toLocaleLowerCase("id-ID") === suggested.toLocaleLowerCase("id-ID"));
    const bank = bankOfAccount(suggested);
    return exact || (bank ? accountForBank(data.accounts, bank) : "");
  };
  // Installed bank apps the user hasn't chosen yet. Nothing is ticked until the user taps the one button that names them.
  const detected = enabled.length ? [] : status.apps.filter((app) => app.installed && app.packageName !== "com.android.shell" && accountFor(app.suggestedAccount));
  const names = (enabled.length ? enabled : detected).map((app) => app.name).join(", ");
  const turnOn = () => void run(async () => {
    for (const app of detected) await notificationCapture.setApp({ packageName: app.packageName, account: accountFor(app.suggestedAccount) });
    // The tap that names the apps, with the four facts on screen, is the consent (UU PDP); its receipt is kept.
    if (userId) void grantConsentReceipt(userId, "notification_reader").catch(() => { /* Retried on the next tap. */ });
    awaitingAccess.current = true;
    await notificationCapture.openSettings();
    setAskedAccess(true);
  });
  const summary = health.state === "check" ? t("stateCheck") : health.state === "off" ? t("stateOff") : health.lastCapturedAt ? `${t("stateOn")} · ${ago(health.lastCapturedAt)}` : t("stateOn");
  // Open by default when it is off or needs a check, so the one Fix tap is visible without searching.
  return <SettingsCard title={t("readBankNotifications")} summary={summary} defaultOpen={health.state !== "on"}><section className="notification-access-section">
    <div className="cloud-heading"><span className="connection-icon"><BellRing size={23} /></span><div><h2>{t("readBankNotifications")}</h2><p>{t("readBankNotificationsBody")}</p></div></div>
    <p className={`notification-access-status health-${health.state}`} role="status">{health.state === "check" ? t("notificationHealthStopped") : !status.granted ? t("notificationAccessOff") : !enabled.length ? t("notificationNoApps") : status.paused ? t("notificationPausedFor", { apps: enabled.map((app) => app.name).join(", ") }) : health.lastCapturedAt ? t("notificationHealthOn", { ago: ago(health.lastCapturedAt) }) : t("notificationHealthOnNew")}
      {health.state === "check" && <button className="button primary" disabled={busy} onClick={() => void run(() => notificationCapture.fix())}>{t("fixReader")}</button>}
      {reading && <button className="text-button" disabled={busy} onClick={() => void run(() => notificationCapture.setPaused({ paused: !status.paused }))}>{status.paused ? <><Play size={14} /> {t("resume")}</> : <><Pause size={14} /> {t("pause")}</>}</button>}</p>
    {health.state === "on" && health.quietDays >= 5 && <p className="cloud-note">{t("notificationHealthQuiet", { days: health.quietDays })}</p>}
    {reading && showKeepRunning(status) && keepRunningSteps(status, sleepConfirmed).map((step) => step === "autostart"
      ? <p className="cloud-note" key={step}>{t("xiaomiAutostart")} <button className="text-button" onClick={() => void notificationCapture.openAutostart().catch(() => notify(t("changeNotSaved")))}>{t("openAutostart")}</button></p>
      : step === "battery"
        ? <p className="cloud-note" key={step}>{t("samsungKeepRunning")} <button className="text-button" onClick={() => void notificationCapture.openKeepRunning({ step }).catch(() => notify(t("changeNotSaved")))}>{t("openSettingsShort")}</button></p>
        : <p className="cloud-note" key={step}>{t("samsungNeverSleep")} <button className="text-button" onClick={() => void notificationCapture.openKeepRunning({ step }).then(() => setSleepOpened(true)).catch(() => notify(t("changeNotSaved")))}>{t("openSettingsShort")}</button>
          {sleepOpened && <button className="text-button" onClick={() => { try { localStorage.setItem(SLEEP_DONE_KEY, "1"); } catch { /* Shown again next time. */ } setSleepConfirmed(true); }}>{t("done")}</button>}</p>)}
    <div className="notification-apps">{status.apps.map((app) => {
      const suggested = accountFor(app.suggestedAccount);
      return <div className="notification-app" key={app.packageName}>
        <label className="checkbox-label"><input type="checkbox" checked={!!app.account} disabled={busy || !app.installed || !data.accounts.length || (!app.account && !suggested)} onChange={(event) => void run(() => notificationCapture.setApp({ packageName: app.packageName, account: event.target.checked ? suggested : "" }))} /> {app.name}{!app.installed && <small> · {t("notInstalled")}</small>}</label>
        {(app.account || (app.installed && !suggested && data.accounts.length > 0)) && <ChoiceField className="notification-app-account" label={t("sakuAccountFor", { app: app.name })} hideLabel value={data.accounts.includes(app.account) ? app.account : ""} disabled={busy} placeholder={t("chooseAnAccount")} onValueChange={(account) => void run(() => notificationCapture.setApp({ packageName: app.packageName, account }))} options={data.accounts.map((name) => ({ value: name, label: name }))} />}
      </div>;
    })}</div>
    <label className="switch-row"><span>{t("tidyMerchantNames")}<small id="tidy-names-body" className="switch-help">{t("tidyMerchantNamesBody")}</small></span><input type="checkbox" role="switch" aria-label={t("tidyMerchantNames")} aria-describedby="tidy-names-body" checked={cleaning} disabled={!userId} onChange={(event) => {
      if (!userId) return;
      const enabled = event.target.checked;
      setCleaningChoice({ owner: userId, enabled });
      void (enabled ? grantConsentReceipt(userId, "merchant_tidy") : withdrawConsentReceipt(userId, "merchant_tidy")).catch(() => { /* Retried on the next check. */ });
    }} /></label>
    {!status.granted && (enabled.length || detected.length) > 0 && <div className="notification-disclosure">
      <p><strong>{t("whatSakuReads")}</strong> {t("whatSakuReadsBody", { apps: names })}</p>
      <p><strong>{t("whatItKeeps")}</strong> {t("whatItKeepsBody")}</p>
      <p><strong>{t("whereItStays")}</strong> {t("whereItStaysBody")}</p>
      <p><strong>{t("howToStop")}</strong> {t("howToStopBody")}</p>
    </div>}
    <div className="settings-actions">{status.granted
      ? <button className="button secondary" disabled={busy} onClick={() => void notificationCapture.openSettings()}><Settings size={16} />{t("manageNotificationAccess")}</button>
      : <button className="button primary" disabled={busy || !names} onClick={turnOn}><BellRing size={16} />{names ? t("turnOnReaderFor", { apps: names }) : t("turnOnReader")}</button>}</div>
    {!status.granted && !names && <small className="cloud-note">{t(!status.apps.some((app) => app.installed)
      ? "readerNeedsInstalledApp" : data.accounts.length ? "readerNeedsAccountChoice" : "readerNeedsAccount")}</small>}
    {restrictedHelp && <p className="cloud-note">{t("restrictedSettingsHelp")} <button className="text-button" onClick={() => void run(() => notificationCapture.openSettings({ appInfo: true }))}>{t("openReaderAppInfo")}</button></p>}
  </section></SettingsCard>;
}
