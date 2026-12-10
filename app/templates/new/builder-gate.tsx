"use client";
import dynamic from "next/dynamic";
import TemplateEngineGate from "@/components/template-engine-gate";
const Builder = dynamic(() => import("./template-builder"), {
  ssr: false,
  loading: () => <p className="list-state">Opening template builder…</p>,
});
export default function BuilderGate({ templateId }: { templateId?: string }) {
  return templateId ? <TemplateEngineGate templateId={templateId} editTemplate><Builder templateId={templateId} /></TemplateEngineGate> : <Builder />;
}
