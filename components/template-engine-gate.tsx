"use client";
import { useEffect, useState, type ReactNode } from "react";
import { templateJson, type TemplateDetail } from "@/lib/template-api";

/** Open the field-box editor while preserving saved Word-template recovery. */
export default function TemplateEngineGate({ templateId, draftId, children }: {
  templateId: string; draftId?: string | null; editTemplate?: boolean; children: ReactNode;
}) {
  const [kind, setKind] = useState<string | null>(null), [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    void templateJson<TemplateDetail>(`/api/templates/${templateId}${draftId ? `?draft_id=${draftId}` : ""}`)
      .then(async template => {
        if (template.editor_kind === "native-docx") {
          await templateJson(`/api/templates/${templateId}/restore-overlay`, { method: "POST" });
        }
        if (!cancelled) setKind("pdf");
      })
      .catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not open template"); });
    return () => { cancelled = true; };
  }, [templateId, draftId]);
  if (error) return (
    <div className="list-state">
      <p role="alert">{error}</p>
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Full navigation avoids this project's Vinext Link runtime mismatch. */}
      <a className="back-link" href="/">Back to template library</a>
    </div>
  );
  if (!kind) return <p className="list-state">Opening document…</p>;
  return children;
}
