"use client";
// Full navigation avoids the Vinext Link runtime mismatch.
import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, Pencil, Plus, Trash2, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useApplicationAccess } from "@/components/application-access";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  type TemplateSummary,
  templateApiBase,
  templateJson,
} from "@/lib/template-api";

type Card = {
  id: string;
  title: string;
  archived: boolean;
  url: string;
  thumbnail: string;
};
function TemplateCard({
  card,
  restoring,
  onArchive,
  onRestore,
  onDelete,
  onRename,
}: {
  card: Card;
  restoring: boolean;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onRename: (title: string) => Promise<void>;
}) {
  const { canEdit } = useApplicationAccess();
  const [editing, setEditing] = useState(false),
    [title, setTitle] = useState(card.title),
    [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  const renameButton = useRef<HTMLButtonElement>(null);
  const closeRename = () => {
    setEditing(false);
    setError("");
    window.requestAnimationFrame(() => renameButton.current?.focus());
  };
  const save = async () => {
    if (saving) return;
    if (!title.trim()) {
      setError("Enter a template name.");
      return;
    }
    if (title.trim() === card.title) {
      closeRename();
      return;
    }
    setSaving(true);
    try {
      await onRename(title.trim());
      closeRename();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not rename template",
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <article className="template-card">
      <a
        href={card.url}
        className="template-card-preview"
        aria-label={`Open ${card.title}`}
      >
        <img src={card.thumbnail} alt={`${card.title} blank form`} loading="lazy" />
      </a>
      <div className="template-card-body">
        <div className="template-card-title">
          <span className="template-icon">
            <FileText size={19} />
          </span>
          {editing ? (
            <div className="rename-inline">
              <Input
                aria-label={`New name for ${card.title}`}
                autoFocus
                onFocus={(event) => event.target.select()}
                value={title}
                maxLength={100}
                readOnly={saving}
                onChange={(event) => setTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void save();
                  if (event.key === "Escape" && !saving) closeRename();
                }}
              />
              <Button size="sm" disabled={saving} onClick={() => void save()}>
                {saving ? "Saving…" : "Save"}
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Cancel rename"
                disabled={saving}
                onClick={closeRename}
              >
                <X size={16} />
              </Button>
            </div>
          ) : (
            <>
              <h3>{card.title}</h3>
              {canEdit && <Button
                ref={renameButton}
                size="icon"
                variant="ghost"
                title="Rename"
                aria-label={`Rename ${card.title}`}
                onClick={() => {
                  setTitle(card.title);
                  setEditing(true);
                }}
              >
                <Pencil size={16} />
              </Button>}
            </>
          )}
          {canEdit && !card.archived && !editing && (
            <Button
              size="icon"
              variant="ghost"
              title="Archive template"
              aria-label={`Delete ${card.title}`}
              onClick={onArchive}
            >
              <Trash2 size={16} />
            </Button>
          )}
        </div>
        <p>
          {card.archived
            ? "Archived — saved reports are retained."
            : "Create or continue reports using this template."}
        </p>
        <div className="template-card-actions">
          <Button asChild size="sm">
            <a href={card.url}>
              {card.archived ? "View saved reports" : "Open template"}
            </a>
          </Button>
          {canEdit && !card.archived && (
            <Button asChild size="sm" variant="outline">
              <a href={`/templates/custom/${card.id}/edit`}>Edit template</a>
            </Button>
          )}
          {canEdit && card.archived && (
            <>
              <Button
                size="sm"
                variant="outline"
                aria-label={`Recover ${card.title}`}
                disabled={restoring}
                onClick={onRestore}
              >
                <RotateCcw size={14} /> {restoring ? "Recovering…" : "Recover"}
              </Button>
              <Button
                size="sm"
                variant="destructive"
                aria-label={`Permanently delete ${card.title}`}
                onClick={onDelete}
              >
                <Trash2 size={14} /> Delete permanently
              </Button>
            </>
          )}
        </div>
        {error && (
          <p className="catalog-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </article>
  );
}

export default function Home() {
  const { canEdit } = useApplicationAccess();
  const [cards, setCards] = useState<Card[]>([]),
    [showArchived, setShowArchived] = useState(false);
  const [pending, setPending] = useState<Card | null>(null),
    [confirming, setConfirming] = useState(false),
    [busy, setBusy] = useState(false),
    [actionError, setActionError] = useState(""),
    [restoring, setRestoring] = useState<string[]>([]),
    [notice, setNotice] = useState(""),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const load = useCallback(async () => {
    const results = await Promise.allSettled([
      templateJson<{ templates: TemplateSummary[] }>("/api/templates"),
      templateJson<{ templates: TemplateSummary[] }>(
        "/api/templates?archived=true",
      ),
    ]);
    const toCard = (item: TemplateSummary): Card => ({
      id: item.id,
      title: item.title,
      archived: !!item.archived,
      url: `/templates/custom/${item.id}`,
      thumbnail: `${templateApiBase()}/api/templates/${item.id}/thumbnail`,
    });
    setCards((current) =>
      results.flatMap((result, index) =>
        result.status === "fulfilled"
          ? result.value.templates.map(toCard)
          : current.filter((card) => card.archived === (index === 1)),
      ),
    );
    const failed = results.find((result) => result.status === "rejected");
    setError(
      failed?.status === "rejected"
        ? String(failed.reason?.message || "Could not load templates")
        : "",
    );
    setLoading(false);
  }, []);
  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);
  const retry = () => {
    setLoading(true);
    setError("");
    void load();
  };
  const confirm = (card: Card) => {
    setPending(card);
    setActionError("");
    setNotice("");
    setConfirming(true);
  };
  const archive = async () => {
    if (!pending) return;
    setBusy(true);
    setActionError("");
    try {
      await templateJson(
        pending.archived
          ? `/api/templates/${pending.id}/permanent?confirmed=true`
          : `/api/templates/${pending.id}`,
        {
          method: "DELETE",
        },
      );
      await load();
      setConfirming(false);
      setNotice(
        pending.archived
          ? `Permanently deleted “${pending.title}”.`
          : `Archived “${pending.title}”. Find it under Show archived templates.`,
      );
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : "Could not change template",
      );
    } finally {
      setBusy(false);
    }
  };
  const restore = async (card: Card) => {
    setRestoring((current) => [...current, card.id]);
    setNotice("");
    setActionError("");
    try {
      await templateJson(`/api/templates/${card.id}/restore`, {
        method: "POST",
      });
      await load();
      setNotice(`Recovered “${card.title}”. It is back in your active templates.`);
    } catch (cause) {
      setActionError(
        `Could not recover “${card.title}”. ${cause instanceof Error ? cause.message : "Try again."}`,
      );
    } finally {
      setRestoring((current) => current.filter((id) => id !== card.id));
    }
  };
  const rename = async (card: Card, title: string) => {
    const init = {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    };
    await templateJson(`/api/templates/${card.id}`, init);
    await load();
  };
  const shown = cards.filter((card) => card.archived === showArchived);
  return (
    <main className="catalog-shell">
      <header className="catalog-header">
        <div className="brand-mark">
          <img src="/pamas-logo.png" alt="PAMAS" />
        </div>
        <div>
          <h1>PAMAS</h1>
          <p>Choose a template to create or continue a report.</p>
        </div>
        {canEdit && <Button asChild>
          <a href="/templates/new">
            <Plus size={17} />
            Create new template
          </a>
        </Button>}
      </header>
      <section className="catalog-content">
        <div className="catalog-intro">
          <span className="eyebrow">TEMPLATE LIBRARY</span>
          <h2>Your report templates</h2>
          <p>Each template has its own drafts and report builder.</p>
        </div>
        <label className="template-check">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => setShowArchived(event.target.checked)}
          />
          Show archived templates
        </label>
        {error && (
          <div className="catalog-error mb-4 flex flex-wrap items-center justify-between gap-3" role="alert">
            <span>{error}</span>
            <Button size="sm" variant="outline" onClick={retry}>
              Try again
            </Button>
          </div>
        )}
        {actionError && !confirming && (
          <p className="catalog-error mb-4" role="alert">
            {actionError}
          </p>
        )}
        {notice && (
          <p className="mb-4 text-sm text-slate-600" role="status">
            {notice}
          </p>
        )}
        <div className="template-grid">
          {shown.map((card) => (
            <TemplateCard
              key={card.id}
              card={card}
              restoring={restoring.includes(card.id)}
              onArchive={() => confirm(card)}
              onRestore={() => void restore(card)}
              onDelete={() => confirm(card)}
              onRename={(title) => rename(card, title)}
            />
          ))}
        </div>
        {loading ? (
          !shown.length && (
            <p className="list-state" role="status">
              Loading templates…
            </p>
          )
        ) : (
          !shown.length &&
          !error && (
            <div className="empty-drafts">
              <FileText />
              <h3>{showArchived ? "No archived templates" : "No templates yet"}</h3>
              <p>
                {showArchived
                  ? "Templates you archive appear here, with their saved reports."
                  : canEdit
                    ? "Upload a PDF or Word form to start creating reports."
                    : "An editor needs to create a template before reports appear here."}
              </p>
              {canEdit && !showArchived && (
                <Button asChild>
                  <a href="/templates/new">Create your first template</a>
                </Button>
              )}
            </div>
          )
        )}
      </section>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirming(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.archived
                ? "Permanently delete template?"
                : "Archive template?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.archived ? (
                <>
                  Permanently delete “{pending.title}” and ALL of its past
                  reports (including Recently Deleted), uploaded images, and template versions? This action
                  cannot be undone in the application. Make a database backup
                  first if you want to keep previous records. Other templates
                  are not affected.
                </>
              ) : (
                <>
                  Remove “{pending?.title}” from the active template library?
                  Saved reports and photos will be retained. You can view them
                  or restore the template under Show archived templates.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && (
            <p className="catalog-error" role="alert">
              {actionError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              variant={pending?.archived ? "destructive" : "default"}
              disabled={busy}
              onClick={() => void archive()}
            >
              {busy
                ? "Working…"
                : pending?.archived
                  ? "Delete permanently"
                  : "Archive template"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
