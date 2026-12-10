"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- Full navigation avoids this project's Vinext Link runtime mismatch. */
import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DesktopBackup } from "@/components/desktop-backup";
import { templateJson } from "@/lib/template-api";

function StartingMessage() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 4000);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <p className="startup-message" role="status">
      <LoaderCircle className="spin shrink-0" size={18} aria-hidden="true" />
      {slow ? "Still starting. The first time can take up to a minute." : "Getting your templates ready."}
    </p>
  );
}

export function AppReadiness({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<"starting" | "ready" | "unreachable">("starting");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    templateJson("/api/health").then(
      () => { if (active) setState("ready"); },
      () => { if (active) setState("unreachable"); },
    );
    return () => { active = false; };
  }, [attempt]);

  if (state !== "ready")
    return (
      <main className="startup-page">
        <section className="startup-card" aria-labelledby="startup-heading" aria-busy={state === "starting"}>
          <div className="brand-mark"><img src="/pamas-logo.png" alt="PAMAS" /></div>
          <h1 id="startup-heading">{state === "starting" ? "Starting PAMAS…" : "We couldn’t connect to PAMAS"}</h1>
          {state === "starting" ? <StartingMessage /> : (
            <>
              <p className="startup-message">Your saved work is safe. If trying again does not help, close PAMAS and open it again.</p>
              <Button onClick={() => { setState("starting"); setAttempt((value) => value + 1); }}>Try again</Button>
            </>
          )}
        </section>
      </main>
    );
  return (
    <>
      {window.reportFormatterDesktop && (
        <div className="desktop-bar" role="region" aria-label="Backup">
          <a href="/">PAMAS</a>
          <DesktopBackup />
        </div>
      )}
      {children}
    </>
  );
}
