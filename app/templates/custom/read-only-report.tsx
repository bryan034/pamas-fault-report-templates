"use client";
import { useEffect, useState } from "react";
import TemplatePdfViewer from "@/components/template-pdf-viewer";
import { Button } from "@/components/ui/button";
import { LoaderCircle } from "lucide-react";
import {
  templateJson,
  templateRequest,
  downloadBlob,
  type CustomDraftDetail,
} from "@/lib/template-api";

export default function ReadOnlyReport({
  templateId,
  draftId,
}: {
  templateId: string;
  draftId: string;
}) {
  const [source, setSource] = useState<Uint8Array | null>(null),
    [title, setTitle] = useState("Saved report"),
    [error, setError] = useState(""),
    [downloadError, setDownloadError] = useState(""),
    [downloading, setDownloading] = useState("");
  const base = `/api/templates/${templateId}/drafts/${draftId}`;
  useEffect(() => {
    let active = true;
    void Promise.all([
      templateJson<CustomDraftDetail>(base),
      templateRequest(`${base}/pdf`).then((r) => r.arrayBuffer()),
    ])
      .then(([draft, bytes]) => {
        if (active) {
          setTitle(draft.title);
          setSource(new Uint8Array(bytes));
        }
      })
      .catch((cause) => {
        if (active) setError(cause.message);
      });
    return () => {
      active = false;
    };
  }, [base]);
  const download = async (format: string) => {
    setDownloading(format);
    setDownloadError("");
    try {
      const response = await templateRequest(
        `${base}/download?format=${format}`,
      );
      const blob = await response.blob();
      downloadBlob(
        blob,
        response.headers
          .get("Content-Disposition")
          ?.match(/filename="([^"]+)"/)?.[1] ||
          `${title}.${blob.type.includes("wordprocessingml") ? "docx" : "pdf"}`,
      );
    } catch (cause) {
      setDownloadError(cause instanceof Error ? cause.message : "Download failed");
    } finally {
      setDownloading("");
    }
  };
  return (
    <main className="catalog-shell">
      <section className="catalog-content">
        <a href={`/templates/custom/${templateId}`}>← Saved reports</a>
        <h1>{title}</h1>
        <p>Read-only · Viewer access</p>
        <div className="template-toolbar">
          {[["pdf", "PDF"], ["docx", "Word"], ["original", "original format"]].map(([format, name]) => (
            <Button
              key={format}
              variant="outline"
              disabled={Boolean(downloading)}
              onClick={() => void download(format)}
            >
              {downloading === format && <LoaderCircle size={16} className="spin" />}
              Download {name}
            </Button>
          ))}
        </div>
        {(error || downloadError) && (
          <p role="alert" className="catalog-error">
            {error || downloadError}
          </p>
        )}
        {!error && <TemplatePdfViewer source={source} />}
      </section>
    </main>
  );
}
