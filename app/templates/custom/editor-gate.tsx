"use client";
import dynamic from "next/dynamic";
import TemplateEngineGate from "@/components/template-engine-gate";
const Editor = dynamic(() => import("./template-editor"), {
  ssr: false,
  loading: () => <p className="list-state">Opening report editor…</p>,
});
export default function EditorGate({
  templateId,
  draftId,
}: {
  templateId: string;
  draftId: string | null;
}) {
  return <TemplateEngineGate templateId={templateId} draftId={draftId}><Editor templateId={templateId} draftId={draftId} /></TemplateEngineGate>;
}
