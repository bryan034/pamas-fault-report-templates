"use client";
/* eslint-disable @next/next/no-html-link-for-pages -- Full navigation avoids the current Vinext/Next Link runtime mismatch. */
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Download,
  FilePlus2,
  Pencil,
  Search,
  Trash2,
  RotateCcw,
  X,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useApplicationAccess } from "@/components/application-access";
import {
  CustomDraftSummary,
  TemplateDetail,
  downloadBlob,
  templateApiBase,
  templateJson,
  templateRequest,
} from "@/lib/template-api";

export default function TemplateDraftLibrary({
  templateId,
}: {
  templateId: string;
}) {
  const { canEdit } = useApplicationAccess();
  const [template, setTemplate] = useState<TemplateDetail | null>(null),
    [drafts, setDrafts] = useState<CustomDraftSummary[]>([]);
  const [deletedDrafts, setDeletedDrafts] = useState<CustomDraftSummary[]>([]);
  const [showDeleted, setShowDeleted] = useState(false);
  const [search, setSearch] = useState(""),
    [company, setCompany] = useState(""),
    [from, setFrom] = useState(""),
    [to, setTo] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null),
    [title, setTitle] = useState("");
  const [renameError, setRenameError] = useState(""),
    [savingName, setSavingName] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false),
    [dialogError, setDialogError] = useState("");
  const [deleting, setDeleting] = useState<CustomDraftSummary | null>(null),
    [busy, setBusy] = useState(false);
  const [downloadTarget, setDownloadTarget] =
      useState<CustomDraftSummary | null>(null),
    [downloading, setDownloading] = useState<"pdf" | "docx" | null>(null);
  const [preparingBlank, setPreparingBlank] = useState<"pdf" | "docx" | null>(null);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [problem, setProblem] = useState("");
  const base = `/api/templates/${templateId}`;
  const refreshDeleted = async () => {
    const result = await templateJson<{drafts: CustomDraftSummary[]}>(`${base}/deleted-drafts`);
    setDeletedDrafts(result.drafts);
  };
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      templateJson<TemplateDetail>(base),
      templateJson<{ drafts: CustomDraftSummary[] }>(`${base}/drafts`),
      canEdit ? templateJson<{ drafts: CustomDraftSummary[] }>(`${base}/deleted-drafts`)
        : Promise.resolve({drafts: [] as CustomDraftSummary[]}),
    ])
      .then(([t, d, trash]) => {
        if (!cancelled) {
          setTemplate(t);
          setDrafts(d.drafts);
          setDeletedDrafts(trash.drafts);
        }
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error ? cause.message : "Could not load drafts",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [base, canEdit, attempt]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const companies = useMemo(
    () =>
      [...new Set([...drafts, ...deletedDrafts].map((draft) => draft.company).filter(Boolean))].sort(),
    [drafts, deletedDrafts],
  );
  const companyFilter = companies.includes(company) ? company : "";
  const filtering = !!(search || companyFilter || from || to);
  const clearFilters = () => {
    setSearch("");
    setCompany("");
    setFrom("");
    setTo("");
  };
  const shown = useMemo(
    () =>
      (showDeleted ? deletedDrafts : drafts).filter(
        (draft) =>
          (!search ||
            `${draft.title} ${draft.company}`
              .toLowerCase()
              .includes(search.toLowerCase())) &&
          (!companyFilter || draft.company === companyFilter) &&
          (!from || draft.report_date >= from) &&
          (!to || (!!draft.report_date && draft.report_date <= to)),
      ),
    [drafts, deletedDrafts, showDeleted, search, companyFilter, from, to],
  );
  const report = (cause: unknown, action: string) => {
    setNotice("");
    setProblem(`${action} ${cause instanceof Error ? cause.message : "Try again."}`);
  };
  const succeed = (message: string) => {
    setProblem("");
    setNotice(message);
  };
  const closeRename = () => {
    setRenaming(null);
    setRenameError("");
    const id = renaming;
    window.requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-rename="${id}"]`)?.focus(),
    );
  };
  const rename = async (draft: CustomDraftSummary) => {
    if (savingName) return;
    if (!title.trim()) {
      setRenameError("A draft title is required.");
      return;
    }
    if (title.trim() === draft.title) {
      closeRename();
      return;
    }
    setSavingName(true);
    setRenameError("");
    try {
      const updated = await templateJson<CustomDraftSummary>(
        `${base}/drafts/${draft.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: title.trim() }),
        },
      );
      setDrafts((current) =>
        current.map((item) => (item.id === draft.id ? updated : item)),
      );
      closeRename();
      succeed("Draft renamed.");
    } catch (cause) {
      setRenameError(
        cause instanceof Error ? cause.message : "Could not rename draft",
      );
    } finally {
      setSavingName(false);
    }
  };
  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    setDialogError("");
    try {
      await templateJson(`${base}/drafts/${deleting.id}`, { method: "DELETE" });
      setDrafts((current) =>
        current.filter((draft) => draft.id !== deleting.id),
      );
      setConfirmingDelete(false);
      succeed("Draft moved to Recently Deleted. You can restore it for 30 days.");
      await refreshDeleted().catch((cause) =>
        report(cause, "The draft was deleted, but Recently Deleted could not refresh."),
      );
    } catch (cause) {
      setDialogError(
        cause instanceof Error ? cause.message : "Could not delete draft",
      );
    } finally {
      setBusy(false);
    }
  };
  const restore = async (draft: CustomDraftSummary) => {
    setBusy(true);
    try {
      const restored = await templateJson<CustomDraftSummary>(`${base}/drafts/${draft.id}/restore`, {method: "POST"});
      setDeletedDrafts(current => current.filter(item => item.id !== draft.id));
      setDrafts(current => [restored, ...current.filter(item => item.id !== draft.id)]);
      succeed(`Restored “${draft.title}”. Open Your drafts to continue editing.`);
    } catch (cause) {
      report(cause, `Could not restore “${draft.title}”.`);
      await refreshDeleted().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  const downloadBlank = async (format: "pdf" | "docx") => {
    setPreparingBlank(format);
    setProblem("");
    try {
      let current = template;
      if (current?.editor_kind === "native-docx") {
        current = await templateJson<TemplateDetail>(`${base}/restore-overlay`, { method: "POST" });
        setTemplate(current);
      }
      const response = await templateRequest(`${base}/${format === "pdf" ? "background" : "blank-word"}`);
      downloadBlob(
        await response.blob(),
        `${current?.title || "template"}-blank.${format}`,
      );
    } catch (cause) {
      report(cause, "Could not download the blank template.");
    } finally {
      setPreparingBlank(null);
    }
  };
  const downloadDraft = async (
    draft: CustomDraftSummary,
    format: "pdf" | "docx",
  ) => {
    setDownloading(format);
    setDialogError("");
    try {
      const response = await templateRequest(
        `${base}/drafts/${draft.id}/download?format=${format}`,
      );
      const filename =
        response.headers
          .get("Content-Disposition")
          ?.match(/filename="([^"]+)"/)?.[1] || `${draft.title}.${format}`;
      downloadBlob(await response.blob(), filename);
      setDownloadOpen(false);
    } catch (cause) {
      setDialogError(
        cause instanceof Error ? cause.message : "Could not download draft",
      );
    } finally {
      setDownloading(null);
    }
  };
  const hasCompany =
      template?.definition.fields.some((field) => field.role === "company") ||
      [...drafts, ...deletedDrafts].some((draft) => !!draft.company),
    hasDate =
      template?.definition.fields.some(
        (field) => field.role === "report_date",
      ) || [...drafts, ...deletedDrafts].some((draft) => !!draft.report_date);
  return (
    <main className="catalog-shell">
      <header className="catalog-header">
        <a href="/" className="back-link">
          <ArrowLeft size={18} /> All templates
        </a>
        <div className="catalog-header-heading">
          <h1>{template?.title || "Report template"}</h1>
          <p>Saved drafts and new reports</p>
        </div>
      </header>
      <section className="catalog-content">
        <div className="catalog-intro">
          <span className="eyebrow">REPORTS</span>
          <h2>{showDeleted ? "Recently Deleted" : "Your drafts"}</h2>
          <p>{showDeleted
            ? "Restore deleted drafts within 30 days. After that they are permanently deleted."
            : "Open a saved report or start with empty fields."}</p>
        </div>
        <div className="template-toolbar report-library-actions">
          {canEdit && <>
            <Button size="sm" aria-pressed={!showDeleted} variant={showDeleted ? "outline" : "default"} onClick={() => setShowDeleted(false)}>
              Your drafts{template && ` (${drafts.length})`}
            </Button>
            <Button size="sm" aria-pressed={showDeleted} variant={showDeleted ? "default" : "outline"} onClick={() => {
              setShowDeleted(true);
              void refreshDeleted().catch(cause => report(cause, "Could not refresh Recently Deleted."));
            }}>
              <Trash2 size={15} /> Recently Deleted{template && ` (${deletedDrafts.length})`}
            </Button>
          </>}
          <Button
            variant="outline"
            size="sm"
            disabled={!template || !!preparingBlank}
            onClick={() => void downloadBlank("pdf")}
          >
            {preparingBlank === "pdf" ? "Preparing…" : "Download blank PDF"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!template || !!preparingBlank}
            onClick={() => void downloadBlank("docx")}
          >
            {preparingBlank === "docx" ? "Preparing…" : "Download blank Word"}
          </Button>
          {canEdit && !template?.archived && (
            <>
              <Button asChild size="sm">
                <a href={`/templates/custom/${templateId}/edit`}>
                  Edit template
                </a>
              </Button>
              {template && (
                <Button asChild size="sm" className="new-report-action">
                  <a href={`/templates/custom/${templateId}/new`}>
                    <FilePlus2 size={17} /> New report
                  </a>
                </Button>
              )}
            </>
          )}
          {template?.archived && (
            <p>
              This template is archived. Its saved reports remain available.
            </p>
          )}
        </div>
        <div className="draft-filters">
          <label>
            <span>Search title or company</span>
            <div className="search-input">
              <Search size={17} />
              <Input
                placeholder="Search drafts"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </label>
          {hasCompany && (
            <label>
              <span>Company</span>
              <select
                value={companyFilter}
                onChange={(event) => setCompany(event.target.value)}
              >
                <option value="">All companies</option>
                {companies.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          )}
          {hasDate && (
            <>
              <label>
                <span>Job date from</span>
                <Input
                  type="date"
                  value={from}
                  onChange={(event) => setFrom(event.target.value)}
                />
              </label>
              <label>
                <span>Job date to</span>
                <Input
                  type="date"
                  value={to}
                  onChange={(event) => setTo(event.target.value)}
                />
              </label>
            </>
          )}
        </div>
        {error ? (
          <div className="catalog-error flex flex-wrap items-center justify-between gap-3" role="alert">
            <span>{error}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setError("");
                setAttempt((value) => value + 1);
              }}
            >
              Try again
            </Button>
          </div>
        ) : !template ? (
          <p className="list-state" role="status">Loading drafts…</p>
        ) : !shown.length ? (
          <div className="empty-drafts">
            <FilePlus2 />
            <h3>{(showDeleted ? deletedDrafts : drafts).length ? "No matching drafts" : showDeleted ? "No recently deleted drafts" : "No drafts yet"}</h3>
            {filtering && (showDeleted ? deletedDrafts : drafts).length ? (
              <>
                <p>Try a different search, company or date range.</p>
                <Button variant="outline" onClick={clearFilters}>
                  Clear filters
                </Button>
              </>
            ) : (
              <>
                <p>{showDeleted ? "Deleted drafts appear here for up to 30 days." : canEdit && !template.archived ? "Create a report and give it a title before saving." : "Saved reports for this template appear here."}</p>
                {canEdit && !showDeleted && !template.archived && (
                  <Button asChild>
                    <a href={`/templates/custom/${templateId}/new`}>
                      Create report
                    </a>
                  </Button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="draft-grid">
            {shown.map((draft) => (
              <article className="draft-card" key={draft.id}>
                {showDeleted ? (
                  <div className="draft-thumbnail">
                    <img src={`${templateApiBase()}${base}/thumbnail`} alt="Deleted report template" />
                  </div>
                ) : <a
                  className="draft-thumbnail"
                  href={`/templates/custom/${templateId}/drafts/${draft.id}`}
                  aria-label={`Open ${draft.title}`}
                >
                  <img
                    src={`${templateApiBase()}${base}/thumbnail`}
                    alt="Blank report template"
                  />
                </a>}
                <div className="draft-card-body">
                  <div className="draft-card-heading">
                    {renaming === draft.id ? (
                      <div className="rename-inline">
                        <Input
                          aria-label={`New title for ${draft.title}`}
                          autoFocus
                          onFocus={(event) => event.target.select()}
                          value={title}
                          maxLength={100}
                          readOnly={savingName}
                          onChange={(event) => setTitle(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void rename(draft);
                            if (event.key === "Escape" && !savingName) closeRename();
                          }}
                        />
                        <Button size="sm" disabled={savingName} onClick={() => void rename(draft)}>
                          {savingName ? "Saving…" : "Save"}
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label="Cancel rename"
                          disabled={savingName}
                          onClick={closeRename}
                        >
                          <X size={16} />
                        </Button>
                      </div>
                    ) : (
                      <>
                        <h3>{draft.title}</h3>
                        {!showDeleted && <div className="draft-card-actions">
                          {canEdit && (
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Rename ${draft.title}`}
                              title="Rename"
                              data-rename={draft.id}
                              onClick={() => {
                                setRenameError("");
                                setRenaming(draft.id);
                                setTitle(draft.title);
                              }}
                            >
                              <Pencil size={16} />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Download ${draft.title}`}
                            title="Download"
                            onClick={() => {
                              setDialogError("");
                              setDownloadTarget(draft);
                              setDownloadOpen(true);
                            }}
                          >
                            <Download size={16} />
                          </Button>
                        </div>}
                      </>
                    )}
                  </div>
                  {renaming === draft.id && renameError && (
                    <p className="catalog-error" role="alert">{renameError}</p>
                  )}
                  {draft.company && <p>{draft.company}</p>}
                  <time dateTime={draft.created_at}>
                    Created {new Date(draft.created_at).toLocaleString()}
                  </time>
                  {showDeleted && <>
                    <p>Deleted {new Date(draft.deleted_at!).toLocaleString()}</p>
                    <p>Permanently deletes {new Date(draft.expires_at!).toLocaleString()}</p>
                  </>}
                  <div className="draft-card-footer">
                    {showDeleted ? (
                      <Button size="sm" disabled={busy} onClick={() => void restore(draft)} aria-label={`Restore ${draft.title}`}>
                        <RotateCcw size={15} /> Restore draft
                      </Button>
                    ) : <Button asChild size="sm" variant="outline">
                      <a
                        href={`/templates/custom/${templateId}/drafts/${draft.id}`}
                      >
                        {canEdit ? "Edit draft" : "View draft"}
                      </a>
                    </Button>}
                    {canEdit && !showDeleted && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="delete-draft"
                        aria-label={`Delete ${draft.title}`}
                        title="Delete"
                        onClick={() => {
                          setDialogError("");
                          setDeleting(draft);
                          setConfirmingDelete(true);
                        }}
                      >
                        <Trash2 size={16} />
                      </Button>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
      {problem ? (
        <div className="feedback-toast" role="alert">
          <p>{problem}</p>
          <Button className="mt-3" size="sm" variant="outline" onClick={() => setProblem("")}>
            Dismiss
          </Button>
        </div>
      ) : notice && (
        <div className="feedback-toast" role="status">
          {notice}
        </div>
      )}
      <Dialog
        open={downloadOpen}
        onOpenChange={(open) => {
          if (!open && !downloading) setDownloadOpen(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Choose a download format</DialogTitle>
            <DialogDescription>
              Download “{downloadTarget?.title}” as a PDF or Word document.
            </DialogDescription>
          </DialogHeader>
          {downloading && (
            <p className="list-state text-sm" role="status">
              Preparing your document. This can take a moment.
            </p>
          )}
          {dialogError && (
            <p className="catalog-error" role="alert">
              {dialogError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={!!downloading}
              onClick={() => setDownloadOpen(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={!!downloading}
              onClick={() => {
                if (downloadTarget) void downloadDraft(downloadTarget, "pdf");
              }}
            >
              {downloading === "pdf" ? "Preparing…" : "Download PDF"}
            </Button>
            <Button
              disabled={!!downloading}
              onClick={() => {
                if (downloadTarget) void downloadDraft(downloadTarget, "docx");
              }}
            >
              {downloading === "docx" ? "Preparing…" : "Download Word"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirmingDelete}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmingDelete(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete draft?</AlertDialogTitle>
            <AlertDialogDescription>
              Move &quot;{deleting?.title}&quot; to Recently Deleted? You can
              restore it for 30 days before it is permanently deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {dialogError && (
            <p className="catalog-error" role="alert">
              {dialogError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button disabled={busy} onClick={() => void remove()}>
              {busy ? "Deleting…" : "Delete draft"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
