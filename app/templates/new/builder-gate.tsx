"use client";
import dynamic from "next/dynamic";
import TemplateEngineGate from "@/components/template-engine-gate";
import { useApplicationAccess } from "@/components/application-access";
const Builder = dynamic(() => import("./template-builder"), {
  ssr: false,
  loading: () => <p className="list-state">Opening template builder…</p>,
});
export default function BuilderGate({ templateId }: { templateId?: string }) {
  const access = useApplicationAccess();
  if (access.loading) return <p className="list-state">Checking access…</p>;
  if (!access.canEdit)
    return (
      <div className="list-state">
        <p role="alert">{access.error || "Editor access is required to edit templates."}</p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Full navigation avoids this project's Vinext Link runtime mismatch. */}
        <a className="back-link" href="/">Back to template library</a>
      </div>
    );
  return templateId ? <TemplateEngineGate templateId={templateId} editTemplate><Builder templateId={templateId} /></TemplateEngineGate> : <Builder />;
}
