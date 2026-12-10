"use client";
import { useEffect, useState } from "react";

type BackupOutcome = { status: "saved" | "restored" | "cancelled" | "failed"; message?: string; lastBackupAt?: string | null };

/** Provided by desktop/preload.cjs in the Windows app; absent in web deployments. */
type DesktopBridge = {
  lastBackupAt(): Promise<string | null>;
  backup(): Promise<BackupOutcome>;
  restore(): Promise<BackupOutcome>;
};

declare global {
  interface Window {
    reportFormatterDesktop?: DesktopBridge;
  }
}

const describe = (value: string | null | undefined) =>
  value
    ? `Last backup: ${new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`
    : "Not backed up yet";

export function DesktopBackup() {
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);
  const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    window.reportFormatterDesktop?.lastBackupAt().then(setLastBackupAt)
      .catch(() => setProblem("Could not read the last backup date."));
  }, []);

  async function run(action: "backup" | "restore") {
    const bridge = window.reportFormatterDesktop;
    if (!bridge) return;
    setBusy(action);
    setProblem("");
    try {
      const outcome = await bridge[action]();
      if (outcome.status === "failed") setProblem(outcome.message || "That did not work. Please try again.");
      if (outcome.status === "saved") setLastBackupAt(outcome.lastBackupAt ?? null);
    } catch {
      setProblem(`The ${action} did not finish. Close PAMAS, open it again and retry.`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <span role={problem ? "alert" : undefined}>{problem || describe(lastBackupAt)}</span>
      <button type="button" disabled={!!busy} onClick={() => void run("backup")}>{busy === "backup" ? "Backing up…" : "Back up"}</button>
      <button type="button" disabled={!!busy} onClick={() => void run("restore")}>{busy === "restore" ? "Restoring…" : "Restore"}</button>
    </>
  );
}
