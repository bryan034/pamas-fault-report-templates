"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type SetStateAction } from "react";
import {
  ArrowLeft,
  Download,
  LoaderCircle,
  RotateCcw,
  Trash2,
  UploadCloud,
  Undo2,
  Redo2,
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
import ResizableReportWorkspace, {
  revealSidebarField,
} from "@/components/resizable-report-workspace";
import ReportTitleRequired from "@/components/report-title-required";
import ReportTextInput from "@/components/report-text-input";
import { Input } from "@/components/ui/input";
import ReportPreview, {
  reportConfiguration,
} from "@/components/report-preview";
import ImageExtraction, {
  ExtractionItems,
  extractionMime,
} from "@/components/image-extraction";
import {
  CustomDraftDetail,
  CustomDraftSummary,
  Extraction,
  TemplateDetail,
  TemplateField,
  TemplateReport,
  FieldLayers,
  calculateValues,
  downloadBlob,
  emptyReport,
  prepareImage,
  reportPayload,
  templateJson,
  templateApiBase,
  templateRequest,
} from "@/lib/template-api";
import { nearbyBxFields, type BxLabel } from "@/lib/bx-extraction";
import { readBxPhoto, readPhotos } from "@/lib/template-image-ocr";
import { extractQuotedReading } from "@/lib/template-ocr";
import { extractedValue, fieldsInPageOrder, nextReportField } from "@/lib/template-editing";
import { calculationProblems } from "@/lib/template-calculations";
import { useEditHistory } from "@/lib/use-edit-history";
import { createId } from "@/lib/create-id";

type Snapshot = { report: TemplateReport; images: Record<string, File> };
const matches = (snapshot: Snapshot | null, report: TemplateReport, images: Record<string, File>) =>
  snapshot?.report === report && snapshot.images === images;

export default function TemplateEditor({
  templateId,
  draftId,
  sandbox,
}: {
  templateId: string;
  draftId: string | null;
  sandbox?: {
    template: TemplateDetail;
    blank: Uint8Array;
    onContinue: () => void;
    onSave: () => void;
    busy: boolean;
    error: string;
  };
}) {
  const [template, setTemplate] = useState<TemplateDetail | null>(sandbox?.template || null);
  const history = useEditHistory({
    report: emptyReport(sandbox?.template.definition),
    images: {} as Record<string, File>,
    configuration: reportConfiguration(emptyReport(sandbox?.template.definition)),
  }, 100);
  const { report, images } = history.value;
  const setHistory = history.set;
  const resetHistory = history.reset;
  const dragHistory = useRef({ active: false, recorded: false });
  const setReport = useCallback((update: SetStateAction<TemplateReport>, record = true) => {
    const drag = dragHistory.current;
    const shouldRecord = record && (!drag.active || !drag.recorded);
    setHistory(current => {
      const next = typeof update === "function" ? update(current.report) : update;
      if (next === current.report) return current;
      // Automatic font-driven growth is rendered/persisted, but only user edits
      // to geometry or font sizes should prompt to change future defaults.
      const configuration = !record ? current.configuration : {
        layout: next.layout !== current.report.layout ? next.layout : current.configuration.layout,
        font_sizes: next.styles !== current.report.styles
          ? reportConfiguration(next).font_sizes : current.configuration.font_sizes,
      };
      return { ...current, report: next, configuration };
    }, shouldRecord);
    if (record && drag.active) drag.recorded = true;
  }, [setHistory]);
  const setImages = (update: SetStateAction<Record<string, File>>) => {
    setHistory(current => ({ ...current, images: typeof update === "function" ? update(current.images) : update }));
  };
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [companies, setCompanies] = useState<string[]>([]),
    [activeDraft, setActiveDraft] = useState(draftId);
  const [loading, setLoading] = useState(!sandbox),
    [loadError, setLoadError] = useState(""),
    [notice, setNotice] = useState<string | { message: string; fields?: string[]; error?: boolean }>("");
  const showError = (message: string) => setNotice({ message, error: true });
  const [preview, setPreview] = useState<FieldLayers | null>(null),
    [previewError, setPreviewError] = useState(""),
    [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false),
    [manualSaving, setManualSaving] = useState(false),
    [downloading, setDownloading] = useState<"" | "pdf" | "docx">(""),
    [imageBusy, setImageBusy] = useState("");
  const [saved, setSaved] = useState<Snapshot | null>(null),
    [heldReset, setHeldReset] = useState<Snapshot | null>(null),
    [saveState, setSaveState] = useState<"" | "saved" | "failed">("");
  const [resetOpen, setResetOpen] = useState(false);
  const [cropImage, setCropImage] = useState<{
    fieldId: string;
    file: File;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [previewRetry, setPreviewRetry] = useState(0);
  const assets = useRef<{
    images: Record<string, File>;
    revision: string;
    pending: Promise<string>;
  } | null>(null);
  const [selectedField, setSelectedField] = useState<string | null>(null);
  const [ocrNotes, setOcrNotes] = useState<Record<string, string>>({});
  const imageVersions = useRef<Record<string, number>>({});
  const bxMode = useRef<Record<string, boolean>>({});
  const valueEdits = useRef<Record<string, number>>({});
  const [titleRequired, setTitleRequired] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const pendingTextSelection = useRef<{ id: string; position: number } | null>(null);
  useLayoutEffect(() => {
    const selection = pendingTextSelection.current;
    if (!selection) return;
    const textarea = workspace.current?.querySelector<HTMLTextAreaElement>(
      `[data-sidebar-field="${CSS.escape(selection.id)}"] textarea`,
    );
    if (!textarea) return;
    pendingTextSelection.current = null;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(selection.position, selection.position);
  }, [report.values]);
  const [configurationDialog, setConfigurationDialog] = useState(false);
  const configurationBaseline = useRef(
    JSON.stringify(reportConfiguration(emptyReport())),
  );
  const defaultsRevision = useRef("");
  const base = `/api/templates/${templateId}`;

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), typeof notice !== "string" && notice.error ? 8000 : 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (sandbox) return;
    let cancelled = false;
    void (async () => {
      try {
        const [t, drafts] = await Promise.all([
          templateJson<TemplateDetail>(
            draftId ? `${base}?draft_id=${draftId}` : base,
          ),
          templateJson<{ drafts: CustomDraftSummary[] }>(`${base}/drafts`)
            .catch(() => ({ drafts: [] as CustomDraftSummary[] })),
        ]);
        if (cancelled) return;
        if (t.archived && !draftId)
          throw new Error(
            "This template is archived. Open an existing report or restore the template.",
          );
        setTemplate(t);
        defaultsRevision.current = t.revision_id;
        const names = new Map<string, string>();
        for (const draft of drafts.drafts)
          if (draft.company.trim())
            names.set(draft.company.toLowerCase(), draft.company);
        setCompanies([...names.values()].sort());
        if (draftId) {
          const draft = await templateJson<CustomDraftDetail>(
            `${base}/drafts/${draftId}`,
          );
          const files: Record<string, File> = {};
          await Promise.all(
            draft.images.map(async (image) => {
              const response = await templateRequest(
                `${base}/drafts/${draftId}/images/${image.field_id}`,
              );
              files[image.field_id] = new File(
                [await response.blob()],
                image.filename,
                { type: image.media_type },
              );
            }),
          );
          if (cancelled) return;
          const report = { ...emptyReport(), ...draft.form };
          resetHistory({ report, images: files, configuration: reportConfiguration(report) });
          setSaved({ report, images: files });
          configurationBaseline.current = JSON.stringify(
            reportConfiguration(report),
          );
          setActiveDraft(draft.id);
        } else {
          const report = emptyReport(t.definition), images = {};
          resetHistory({ report, images, configuration: reportConfiguration(report) });
          setSaved({ report, images });
        }
        if (!cancelled) setLoading(false);
      } catch (cause) {
        if (!cancelled) {
          setLoadError(
            cause instanceof Error ? cause.message : "Could not open report",
          );
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [base, draftId]);
  useEffect(() => {
    let cancelled = false;
    const urls = Object.fromEntries(
      Object.entries(images).map(([id, file]) => [
        id,
        URL.createObjectURL(file),
      ]),
    );
    queueMicrotask(() => {
      if (!cancelled) setImageUrls(urls);
    });
    return () => {
      cancelled = true;
      Object.values(urls).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [images]);
  const previewKey = JSON.stringify({
    values: report.values,
    layout: report.layout,
    styles: report.styles,
    rectangles: [],
  });
  useEffect(() => {
    if (!template || loading) return;
    if (dragging) return;
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setPreviewBusy(true);
      setPreviewError("");
      try {
        let token = "";
        if (!sandbox && Object.keys(images).length) {
          if (
            !assets.current ||
            assets.current.images !== images ||
            assets.current.revision !== template.revision_id
          ) {
            const body = reportPayload(
              emptyReport(),
              images,
              template.revision_id,
            );
            assets.current = {
              images,
              revision: template.revision_id,
              pending: templateJson<{ token: string }>(
                `${base}/preview-assets`,
                { method: "POST", body },
              ).then((result) => result.token),
            };
          }
          try {
            token = await assets.current.pending;
          } catch (error) {
            assets.current = null;
            throw error;
          }
        }
        if (cancelled) return;
        const body = reportPayload(
          { ...emptyReport(), ...JSON.parse(previewKey) },
          sandbox ? images : {},
          sandbox ? undefined : template.revision_id,
        );
        if (token) body.append("asset_token", token);
        body.append("layered", "true");
        if (sandbox) {
          body.append("definition_json", JSON.stringify(template.definition));
          body.append(
            "pdf",
            new Blob([new Uint8Array(sandbox.blank).buffer], {
              type: "application/pdf",
            }),
            "preview.pdf",
          );
        }
        const response = await templateRequest(
          sandbox ? "/api/template-try-report" : `${base}/preview`,
          {
            method: "POST",
            body,
            signal: controller.signal,
          },
        );
        const data = (await response.json()) as FieldLayers;
        if (!cancelled) {
          setPreview(data);
          if (data.layout && Object.keys(data.layout).length) {
            setReport(current => {
              // The server echoes every box; merging unchanged ones would autosave an untouched report.
              const moved = Object.entries(data.layout!).filter(([id, box]) => {
                const shown = current.layout[id] || template.definition.fields.find(field => field.id === id);
                return !shown || (["page", "x", "y", "width", "height"] as const).some(key => shown[key] !== box[key]);
              });
              return moved.length ? { ...current, layout: { ...current.layout, ...Object.fromEntries(moved) } } : current;
            }, false);
          }
          setPreviewBusy(false);
        }
      } catch (cause) {
        if (!cancelled) {
          if (
            cause instanceof Error &&
            cause.message.includes("Preview images expired")
          ) {
            assets.current = null;
            setPreviewRetry((value) => value + 1);
            return;
          }
          setPreviewError(
            cause instanceof Error ? cause.message : "Preview unavailable",
          );
          setPreviewBusy(false);
        }
      }
    }, 120);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [base, template, previewKey, images, loading, dragging, previewRetry]);

  const values = useMemo(
    () =>
      template
        ? calculateValues(template.definition, report.values)
        : report.values,
    [template, report.values],
  );
  const calcIssues = useMemo(
    () =>
      template ? calculationProblems(template.definition, values) : [],
    [template, values],
  );
  const calcProblemIds = new Set(calcIssues.flatMap((issue) => issue.fieldIds));
  const extractedItems = useMemo(
    () => [
      ...new Map(
        [
          ...(template?.definition.extractions || []),
          ...report.extractions,
        ].map((item) => [item.id, item]),
      ).values(),
    ],
    [template, report.extractions],
  );
  const missing = useMemo(() => {
    const result = report.title.trim() ? [] : ["Report title"];
    if (!template) return result;
    for (const field of template.definition.fields) {
      if (!field.required) continue;
      const value = values[field.id];
      if (
        field.kind === "image"
          ? !images[field.id]
          : field.kind === "checkbox"
            ? value !== true
            : value === undefined ||
              value === "" ||
              (typeof value === "string" && !value.trim())
      )
        result.push(field.label);
    }
    return result;
  }, [
    template,
    report.title,
    report.readings_confirmed,
    values,
    images,
    extractedItems,
  ]);
  const setValue = (field: TemplateField, value: string | boolean) => {
    valueEdits.current[field.id] = (valueEdits.current[field.id] || 0) + 1;
    setReport((current) => {
      const confirmed = { ...current.readings_confirmed };
      for (const mapping of template?.definition.ocr_mappings || [])
        if (mapping.target_field === field.id)
          confirmed[mapping.image_field] = false;
      for (const item of extractedItems)
        if (item.target_field === field.id) confirmed[item.image_field] = false;
      return {
        ...current,
        values: { ...current.values, [field.id]: value },
        readings_confirmed: confirmed,
      };
    });
  };
  const fieldKeyDown = (event: KeyboardEvent<HTMLElement>, id: string, field?: TemplateField) => {
    if (!template || event.key !== "Enter" || event.nativeEvent.isComposing || event.altKey) return;
    const control = event.target;
    if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement)) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      if (field && ["text", "textarea"].includes(field.kind)) {
        event.preventDefault();
        const start = control instanceof HTMLSelectElement ? 0 : control.selectionStart ?? control.value.length;
        const end = control instanceof HTMLSelectElement ? start : control.selectionEnd ?? start;
        pendingTextSelection.current = { id: field.id, position: start + 1 };
        setValue(field, control.value.slice(0, start) + "\n" + control.value.slice(end));
      }
      return;
    }
    event.preventDefault();
    const next = nextReportField(template.definition.fields, report.layout, id);
    if (!next) return;
    setSelectedField(next.id);
    const container = workspace.current?.querySelector<HTMLElement>(`[data-sidebar-field="${CSS.escape(next.id)}"]`);
    container?.querySelector<HTMLElement>("input, textarea, select")?.focus({ preventScroll: true });
    revealSidebarField(workspace.current, next.id);
  };
  const runOcr = async (fieldId: string, file: File, version: number) => {
    const rules =
      template?.definition.ocr_mappings.filter(
        (rule) => rule.image_field === fieldId,
      ) || [];
    const items = extractedItems.filter((item) => item.image_field === fieldId);
    if (!rules.length && !items.length) return;
    bxMode.current[fieldId] = false;
    const regions = [
      ...rules.map((rule) => rule.region),
      ...items.map((item) => item.region),
    ];
    const targetEdits = { ...valueEdits.current };
    const uniqueRegions = [
      ...new Map(
        regions.map((region) => [JSON.stringify(region), region]),
      ).values(),
    ];
    const uniqueResults = await readPhotos(file, uniqueRegions);
    const byRegion = new Map(
      uniqueRegions.map((region, index) => [
        JSON.stringify(region),
        uniqueResults[index],
      ]),
    );
    const results = regions.map(
      (region) => byRegion.get(JSON.stringify(region))!,
    );
    if (imageVersions.current[fieldId] !== version) return;
    const updates: Record<string, string | boolean> = {},
      raw: Record<string, string> = {},
      notes: string[] = [];
    rules.forEach((rule, index) => {
      const reading = extractQuotedReading(
        results[index].text,
        rule.photo_label,
        rule.qualifier,
      );
      updates[rule.target_field] = reading === null ? "" : String(reading);
      notes.push(
        rule.photo_label +
          ": " +
          (reading === null ? "not found — enter manually" : reading),
      );
    });
    items.forEach((item, index) => {
      const text = results[rules.length + index].text.trim();
      raw[item.id] = text;
      const target = template?.definition.fields.find(
        (field) => field.id === item.target_field,
      );
      if (target) updates[target.id] = extractedValue(text, target) ?? "";
      notes.push(
        item.name + ": " + (text || "not found — retake or enter manually"),
      );
    });
    setReport((current) => ({
      ...current,
      values: {
        ...current.values,
        ...Object.fromEntries(
          Object.entries(updates).filter(
            ([id, value]) => value !== "" && !current.values[id] && (valueEdits.current[id] || 0) === (targetEdits[id] || 0),
          ),
        ),
      },
      extraction_values: { ...current.extraction_values, ...raw },
      readings_confirmed: { ...current.readings_confirmed, [fieldId]: false },
    }));
    setOcrNotes((current) => ({ ...current, [fieldId]: notes.join("\n") }));
    setNotice([...Object.values(updates), ...Object.values(raw)].some((value) => value !== "")
      ? "Image values extracted. Review them before downloading."
      : "No values could be read from this photo. Enter them manually or try a clearer photo.");
  };
  const runBxOcr = async (fieldId: string) => {
    const file = images[fieldId];
    if (!template || !file || imageBusy) return;
    const targets = nearbyBxFields(template.definition, fieldId, report.layout);
    if (!Object.keys(targets.fields).length) {
      showError("No unambiguous BX1, BX2 or BX3 fields beside this image on the same page. Label and position the BX fields, then try again.");
      return;
    }
    const version = (imageVersions.current[fieldId] || 0) + 1;
    imageVersions.current[fieldId] = version;
    const targetEdits = { ...valueEdits.current };
    setImageBusy(fieldId);
    try {
      const result = await readBxPhoto(file);
      if (imageVersions.current[fieldId] !== version) return;
      const updates: Record<string, string> = {}, notes: string[] = [];
      for (const label of ["BX1", "BX2", "BX3"] as BxLabel[]) {
        const target = targets.fields[label], reading = result.values[label];
        if (!target) {
          notes.push(`${label}: no unique nearby field on this page`);
        } else if (result.ambiguous.includes(label)) {
          notes.push(`${label}: conflicting readings — enter manually`);
        } else if (reading === undefined) {
          notes.push(`${label}: not found clearly — existing value kept`);
        } else if ((valueEdits.current[target.id] || 0) !== (targetEdits[target.id] || 0)) {
          notes.push(`${label}: field edited while reading — your value kept`);
        } else {
          updates[target.id] = reading;
          notes.push(`${label}: ${reading} → ${target.label}`);
        }
      }
      setReport(current => {
        const fresh = Object.entries(updates).filter(([id, value]) =>
          current.values[id] !== value && (valueEdits.current[id] || 0) === (targetEdits[id] || 0));
        if (!fresh.length && current.readings_confirmed[fieldId] === false) return current;
        return {...current, values: {...current.values, ...Object.fromEntries(fresh)},
          readings_confirmed: {...current.readings_confirmed, [fieldId]: false}};
      });
      bxMode.current[fieldId] = true;
      setOcrNotes(current => ({...current, [fieldId]: notes.join("\n")}));
      setNotice(Object.keys(updates).length
        ? "BX values extracted. Review the temperatures against your photo."
        : "No BX values could be filled safely. Existing values were kept; check the image and field labels.");
    } catch (cause) {
      if (imageVersions.current[fieldId] === version)
        showError(cause instanceof Error ? cause.message : "Could not read BX values. Try a clearer photo.");
    } finally {
      setImageBusy("");
    }
  };
  const dropExtraction = (id: string, field: TemplateField) => {
    const item = extractedItems.find((item) => item.id === id);
    if (!item) return;
    const value = extractedValue(report.extraction_values[id] || "", field);
    if (value === null) {
      showError(
        "The extracted text does not match this field type. Retake the crop or enter it manually.",
      );
      return;
    }
    valueEdits.current[field.id] = (valueEdits.current[field.id] || 0) + 1;
    const overrides = extractedItems
      .filter((other) => other.id !== id && other.target_field === field.id)
      .map((other) => ({ ...other, target_field: null }));
    setReport((current) => ({
      ...current,
      values: { ...current.values, [field.id]: value },
      extractions: [
        ...current.extractions.filter(
          (other) =>
            other.id !== id &&
            !overrides.some((override) => override.id === other.id),
        ),
        ...overrides,
        { ...item, target_field: field.id },
      ],
      readings_confirmed: {
        ...current.readings_confirmed,
        [item.image_field]: false,
      },
    }));
  };
  const attach = async (fieldId: string, file: File) => {
    if (imageBusy) {
      showError("Another photo is still being processed. Add this one when it finishes.");
      return;
    }
    if (file.type && !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      showError("Choose a PNG, JPEG or WebP image.");
      return;
    }
    const version = (imageVersions.current[fieldId] || 0) + 1;
    imageVersions.current[fieldId] = version;
    setImageBusy(fieldId);
    let added = false;
    try {
      const prepared = await prepareImage(file);
      if (imageVersions.current[fieldId] !== version) return;
      setImages((current) => ({ ...current, [fieldId]: prepared }));
      bxMode.current[fieldId] = false;
      setOcrNotes(current => ({...current, [fieldId]: ""}));
      setReport((current) => {
        const next = { ...current.values };
        return {
          ...current,
          values: next,
          rectangles: current.rectangles.filter(
            (rect) => rect.image_field !== fieldId,
          ),
          readings_confirmed: {
            ...current.readings_confirmed,
            [fieldId]: false,
          },
        };
      }, false);
      added = true;
      await runOcr(fieldId, prepared, version);
    } catch (cause) {
      showError(
        added
          ? "Photo added, but its values could not be read. Enter them manually or use Read image again."
          : cause instanceof DOMException
            ? "That image could not be opened. Choose another PNG, JPEG or WebP file."
            : cause instanceof Error ? cause.message : "Could not process image",
      );
    } finally {
      setImageBusy("");
    }
  };
  const removeImage = (fieldId: string) => {
    imageVersions.current[fieldId] = (imageVersions.current[fieldId] || 0) + 1;
    setImages((current) => {
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
    setReport((current) => ({
      ...current,
      extraction_values: Object.fromEntries(
        Object.entries(current.extraction_values).filter(
          ([key]) =>
            !extractedItems.some(
              (item) => item.id === key && item.image_field === fieldId,
            ),
        ),
      ),
      rectangles: current.rectangles.filter(
        (rect) => rect.image_field !== fieldId,
      ),
      readings_confirmed: { ...current.readings_confirmed, [fieldId]: false },
    }), false);
    setOcrNotes((current) => {
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const draftRef = useRef(draftId);
  const savesInFlight = useRef<Promise<boolean> | null>(null);
  const failedSave = useRef<Snapshot | null>(null);
  const leaving = useRef(false);
  const unsaved = !sandbox && saved !== null && !matches(saved, report, images) && !matches(heldReset, report, images);
  const persist = async (publishConfiguration: boolean, automatic: boolean) => {
    setSaveState("");
    try {
      const existing = draftRef.current;
      const draft = await templateJson<CustomDraftDetail>(
        existing ? `${base}/drafts/${existing}` : `${base}/drafts`,
        {
          method: existing ? "PUT" : "POST",
          body: reportPayload({ ...report, title: report.title.trim() || "Untitled report" }, images, template?.revision_id),
        },
      );
      failedSave.current = null;
      draftRef.current = draft.id;
      setSaved({ report, images });
      setHeldReset(current => matches(current, report, images) ? null : current);
      setSaveState("saved");
      setActiveDraft(draft.id);
      if (!existing && mounted.current)
        window.history.replaceState(
          null,
          "",
          `/templates/custom/${templateId}/drafts/${draft.id}`,
        );
      const company = template?.definition.fields.find(
        (field) => field.role === "company",
      );
      const name = company
        ? String(report.values[company.id] || "").trim()
        : "";
      if (name)
        setCompanies((current) =>
          current.some((item) => item.toLowerCase() === name.toLowerCase())
            ? current
            : [...current, name].sort(),
        );
      if (publishConfiguration) {
        try {
          const result = await templateJson<TemplateDetail>(
            base + "/report-defaults",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...reportConfiguration(report),
                expected_revision_id:
                  defaultsRevision.current || template?.revision_id,
              }),
            },
          );
          defaultsRevision.current = result.revision_id;
        } catch (cause) {
          showError(
            "Draft saved, but future defaults were not updated: " +
              (cause instanceof Error ? cause.message : "Please try again."),
          );
          return true;
        }
      }
      if (!automatic) {
        configurationBaseline.current = JSON.stringify(history.value.configuration);
        setNotice(
          missing.length
            ? { message: "Draft saved. Still blank:", fields: missing }
            : "Draft saved. All required fields are filled.",
        );
      }
      return true;
    } catch (cause) {
      const alreadyFailing = failedSave.current !== null;
      failedSave.current = { report, images };
      setSaveState("failed");
      if (!automatic || !alreadyFailing)
        showError(cause instanceof Error ? cause.message : "Could not save draft");
      return false;
    }
  };
  const save = async (publishConfiguration = false, automatic = false) => {
    if (!automatic) {
      setConfigurationDialog(false);
      setManualSaving(true);
    }
    setSaving(true);
    // Queue behind an in-flight save so a click during autosave is not dropped
    // and a new report is never created twice.
    const previous = savesInFlight.current;
    const run = (async () => {
      await previous;
      return persist(publishConfiguration, automatic);
    })();
    savesInFlight.current = run;
    const succeeded = await run;
    if (savesInFlight.current === run) {
      savesInFlight.current = null;
      setSaving(false);
    }
    if (!automatic) setManualSaving(false);
    return succeeded;
  };

  useEffect(() => {
    if (!unsaved || loading || !template || loadError || saving) return;
    if (matches(failedSave.current, report, images)) return;
    const timer = window.setTimeout(() => void save(false, true), 600);
    return () => window.clearTimeout(timer);
    // Save the current snapshot after edits settle; in-flight saves finish first.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, images, loading, template, saving, unsaved, loadError]);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (leaving.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
  const saveStatus = saving
    ? "Saving…"
    : saveState === "failed" && unsaved
      ? "Not saved — use Save draft to retry"
      : matches(heldReset, report, images) && activeDraft
        ? "Reset not saved — the saved draft is unchanged"
        : saveState === "saved"
          ? unsaved ? "Unsaved changes" : "All changes saved"
          : "";
  const download = async (format: "pdf" | "docx") => {
    setDownloading(format);
    try {
      const response = await templateRequest(`${base}/generate?format=${format}`, {
        method: "POST",
        body: reportPayload(report, images, template?.revision_id),
      });
      const filename =
        response.headers
          .get("Content-Disposition")
          ?.match(/filename="([^"]+)"/)?.[1] ||
        `${report.title.trim() || "Report"}.${format}`;
      downloadBlob(await response.blob(), filename);
    } catch (cause) {
      showError(
        cause instanceof Error ? cause.message : "Could not download report",
      );
    } finally {
      setDownloading("");
    }
  };
  const reset = () => {
    for (const key of Object.keys(images))
      imageVersions.current[key] = (imageVersions.current[key] || 0) + 1;
    const next = { report: emptyReport(template?.definition), images: {} };
    setHistory({ ...next, configuration: reportConfiguration(next.report) });
    setHeldReset(next);
    setOcrNotes({});
    setResetOpen(false);
    setNotice(
      "Report fields reset. The saved draft is unchanged until you save or edit again.",
    );
  };

  const stepHistory = (redo = false) => {
    if (loading || imageBusy || cropImage || dragging) return;
    if (!(redo ? history.canRedo : history.canUndo)) return;
    setHeldReset(null);
    for (const field of template?.definition.fields || []) {
      imageVersions.current[field.id] = (imageVersions.current[field.id] || 0) + 1;
      valueEdits.current[field.id] = (valueEdits.current[field.id] || 0) + 1;
    }
    setOcrNotes({});
    if (redo) history.redo();
    else history.undo();
  };
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      if (cropImage || configurationDialog || resetOpen || titleRequired) return;
      // Swallow the shortcut even while busy: native input undo would desync the report.
      event.preventDefault();
      stepHistory(key === "y" || event.shiftKey);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  if (loadError)
    return (
      <main className="catalog-shell">
        <section className="catalog-content">
          <a className="back-link" href={`/templates/custom/${templateId}`}>
            <ArrowLeft size={18} /> Draft library
          </a>
          <p className="catalog-error" role="alert">
            {loadError}
          </p>
          <Button variant="outline" onClick={() => window.location.reload()}>
            Try again
          </Button>
        </section>
      </main>
    );
  if (loading || !template)
    return (
      <main className="catalog-shell">
        <section className="catalog-content">
          <p className="list-state">Opening report…</p>
        </section>
      </main>
    );

  return (
    <main className="app-shell report-shell">
      <header className="topbar">
        <a
          className="editor-back"
          href={
            sandbox ? "#continue-editing" : `/templates/custom/${templateId}`
          }
          onClick={(event) => {
            if (sandbox) {
              event.preventDefault();
              sandbox.onContinue();
              return;
            }
            if (!unsaved || matches(failedSave.current, report, images)) return;
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            const destination = event.currentTarget.href;
            void save(false, true).then((succeeded) => {
              if (!succeeded) return;
              leaving.current = true;
              window.location.assign(destination);
            });
          }}
          aria-label={
            sandbox ? "Continue editing template" : "Back to draft library"
          }
        >
          <ArrowLeft />
        </a>
        <div className="topbar-title">
          <h1>{template.title}</h1>
          <p>
            {sandbox
              ? "Unsaved report creation preview — test values are not saved"
              : activeDraft
                ? "Editing saved draft"
                : "New report"}
          </p>
        </div>
        <div className="topbar-actions">
          <Button data-report-history variant="outline" disabled={!history.canUndo || loading || !!imageBusy || !!cropImage || dragging} onClick={() => stepHistory()} title="Undo (Ctrl/Cmd+Z)">
            <Undo2 size={16} /> Undo
          </Button>
          <Button data-report-history variant="outline" disabled={!history.canRedo || loading || !!imageBusy || !!cropImage || dragging} onClick={() => stepHistory(true)} title="Redo (Ctrl/Cmd+Shift+Z or Ctrl+Y)">
            <Redo2 size={16} /> Redo
          </Button>
          {sandbox ? (
            <>
              <Button variant="outline" onClick={sandbox.onContinue}>
                Continue editing
              </Button>
              <Button disabled={sandbox.busy} onClick={sandbox.onSave}>
                Save template
              </Button>
            </>
          ) : (
            <>
              <Button
                ref={resetButton}
                variant="outline"
                onClick={() => setResetOpen(true)}
                disabled={Boolean(imageBusy)}
              >
                <RotateCcw size={16} /> Reset
              </Button>
              <Button
                ref={saveButton}
                variant={report.title.trim() ? "default" : "outline"}
                className={!report.title.trim() ? "save-title-missing" : ""}
                onClick={() => {
                  if (!report.title.trim()) {
                    setTitleRequired(true);
                    return;
                  }
                  if (
                    JSON.stringify(history.value.configuration) !==
                    configurationBaseline.current
                  )
                    setConfigurationDialog(true);
                  else void save();
                }}
                disabled={manualSaving || Boolean(imageBusy)}
              >
                {manualSaving && <LoaderCircle className="spin" />}Save draft
              </Button>
              <Button
                className={missing.length ? "download-incomplete" : ""}
                onClick={() => void download("pdf")}
                disabled={Boolean(downloading) || Boolean(imageBusy)}
                title={
                  missing.length
                    ? `${missing.length} required fields or reviews outstanding; partial PDFs are allowed`
                    : "Download completed PDF"
                }
              >
                {downloading === "pdf" ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />} Download PDF
              </Button>
              <Button
                variant="outline"
                className={missing.length ? "download-incomplete" : ""}
                onClick={() => void download("docx")}
                disabled={Boolean(downloading) || Boolean(imageBusy)}
                title="Fixed-layout Word export with editable report values"
              >
                {downloading === "docx" ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />} Download Word
              </Button>
            </>
          )}{" "}
        </div>
      </header>
      {sandbox?.error && (
        <p className="catalog-error" role="alert">
          {sandbox.error}
        </p>
      )}
      <ResizableReportWorkspace workspaceRef={workspace}>
        <aside className="template-sidebar">
          <label
            data-sidebar-field="report_title"
            onKeyDown={(event) => fieldKeyDown(event, "report_title")}
            className={`field-stack${!report.title.trim() ? " is-empty" : ""}`}
          >
            <span>Report title</span>
            <Input
              ref={titleInput}
              value={report.title}
              maxLength={100}
              placeholder="Required to save a draft"
              onChange={(event) =>
                setReport((current) => ({
                  ...current,
                  title: event.target.value,
                }))
              }
            />
          </label>
          {calcIssues.length > 0 && (
            <div className="calculation-errors" role="alert">
              {calcIssues.map((issue) => (
                <p key={issue.message}>{issue.message}</p>
              ))}
            </div>
          )}
          {fieldsInPageOrder(template.definition.fields, report.layout).filter((field) => field.kind !== "calculated").map(
            (field) => {
              const value = values[field.id] ?? "";
              const blank =
                field.kind === "image"
                  ? !images[field.id]
                  : field.kind === "checkbox"
                    ? value !== true
                    : value === "";
              if (field.kind === "image") {
                const mappings = template.definition.ocr_mappings.filter(
                  (rule) => rule.image_field === field.id,
                );
                const hasReadings =
                  Boolean(ocrNotes[field.id]) || mappings.length > 0 ||
                  extractedItems.some((item) => item.image_field === field.id);
                return (
                  <section
                    className="template-image-input"
                    key={field.id}
                    data-sidebar-field={field.id}
                    data-preview-active={
                      selectedField === field.id || undefined
                    }
                  >
                    <h2 id={`image-heading-${field.id}`}>{field.label}</h2>
                    <div
                      className={`template-image-drop${blank && field.required ? " is-empty" : ""}`}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={(event) => {
                        event.preventDefault();
                        const file = event.dataTransfer.files[0];
                        if (file) void attach(field.id, file);
                      }}
                    >
                      {imageUrls[field.id] && (
                        <img
                          src={imageUrls[field.id]}
                          alt={`${field.label} upload`}
                        />
                      )}
                      <p>
                        {imageBusy === field.id
                          ? "Preparing image / reading labels…"
                          : hasReadings
                            ? "Reads your named image crops"
                            : "Upload a photo, then extract BX values from anywhere in it"}
                      </p>
                      <label className="template-file-label focus-within:ring-2 focus-within:ring-ring">
                        <UploadCloud size={16} />{" "}
                        {images[field.id]
                          ? "Replace image"
                          : "Choose or drop image"}
                        <input
                          type="file"
                          aria-describedby={`image-heading-${field.id}`}
                          accept="image/png,image/jpeg,image/webp"
                          disabled={Boolean(imageBusy)}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            if (file) void attach(field.id, file);
                            event.target.value = "";
                          }}
                        />
                      </label>
                      {images[field.id] && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-describedby={`image-heading-${field.id}`}
                          onClick={() => removeImage(field.id)}
                        >
                          <Trash2 size={14} /> Remove
                        </Button>
                      )}
                    </div>
                    {images[field.id] && (
                      <Button
                        size="sm"
                        aria-describedby={`image-heading-${field.id}`}
                        disabled={Boolean(imageBusy)}
                        onClick={() => void runBxOcr(field.id)}
                      >
                        {imageBusy === field.id ? "Reading image…" : "Extract BX values from image"}
                      </Button>
                    )}
                    {images[field.id] && (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-describedby={`image-heading-${field.id}`}
                        disabled={Boolean(imageBusy)}
                        onClick={() =>
                          setCropImage({
                            fieldId: field.id,
                            file: images[field.id],
                          })
                        }
                      >
                        Extract data from image
                      </Button>
                    )}
                    <ExtractionItems
                      items={extractedItems.filter(
                        (item) => item.image_field === field.id,
                      )}
                      values={report.extraction_values}
                      fields={template.definition.fields}
                      canRemove={(item) => !template.definition.extractions.some((original) => original.id === item.id)}
                      onRemove={(id) =>
                        setReport((current) => {
                          const extraction_values = { ...current.extraction_values };
                          delete extraction_values[id];
                          return {
                            ...current,
                            extractions: current.extractions.filter((other) => other.id !== id),
                            extraction_values,
                          };
                        })
                      }
                      onAssign={(id, target) => {
                        const destination = template.definition.fields.find(
                          (item) => item.id === target,
                        );
                        if (destination) dropExtraction(id, destination);
                        else {
                          const item = extractedItems.find(
                            (item) => item.id === id,
                          );
                          if (item)
                            setReport((current) => ({
                              ...current,
                              extractions: [
                                ...current.extractions.filter(
                                  (other) => other.id !== id,
                                ),
                                { ...item, target_field: null },
                              ],
                            }));
                        }
                      }}
                    />
                    {hasReadings && images[field.id] && (
                      <div className="template-reading-review">
                        {ocrNotes[field.id] && <pre>{ocrNotes[field.id]}</pre>}
                        <p>
                          Review or correct the extracted values in the fields
                          below.
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={Boolean(imageBusy)}
                          onClick={async () => {
                            if (bxMode.current[field.id]) {
                              await runBxOcr(field.id);
                              return;
                            }
                            const version =
                              (imageVersions.current[field.id] || 0) + 1;
                            imageVersions.current[field.id] = version;
                            setImageBusy(field.id);
                            try {
                              await runOcr(field.id, images[field.id], version);
                            } catch (cause) {
                              showError(
                                cause instanceof Error
                                  ? cause.message
                                  : "Could not read this image. Enter the values manually.",
                              );
                            } finally {
                              setImageBusy("");
                            }
                          }}
                        >
                          Read image again
                        </Button>
                      </div>
                    )}
                  </section>
                );
              }
              if (field.kind === "checkbox")
                return (
                  <label
                    key={field.id}
                    data-sidebar-field={field.id}
                    onFocus={() => setSelectedField(field.id)}
                    onKeyDown={(event) => fieldKeyDown(event, field.id, field)}
                    data-preview-active={
                      selectedField === field.id || undefined
                    }
                    className={`template-checkbox-field${blank && field.required ? " is-empty" : ""}`}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      const id = event.dataTransfer.getData(extractionMime);
                      if (id) dropExtraction(id, field);
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={value === true}
                      onChange={(event) =>
                        setValue(field, event.target.checked)
                      }
                    />
                    <span>{field.label}</span>
                  </label>
                );
              return (
                <label
                  className={`field-stack${blank && field.required ? " is-empty" : ""}${calcProblemIds.has(field.id) ? " is-calculation-error" : ""}`}
                  onFocus={() => setSelectedField(field.id)}
                  key={field.id}
                  data-sidebar-field={field.id}
                  onKeyDown={(event) => fieldKeyDown(event, field.id, field)}
                  data-preview-active={selectedField === field.id || undefined}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    const id = event.dataTransfer.getData(extractionMime);
                    if (id) dropExtraction(id, field);
                  }}
                >
                  <span>
                    {field.label}
                  </span>
                  {["text", "textarea", "number"].includes(field.kind) ? (
                    <ReportTextInput
                      label={field.label}
                      value={String(value)}
                      multiline={field.kind !== "number"}
                      font={report.styles[field.id]?.font ?? field.font}
                      fontSize={report.styles[field.id]?.font_size ?? field.font_size}
                      alignment={report.styles[field.id]?.alignment ?? field.alignment}
                      list={field.role === "company" ? `companies-${field.id}` : undefined}
                      invalid={calcProblemIds.has(field.id)}
                      onChange={(value) => setValue(field, value)}
                    />
                  ) : field.kind === "select" ? (
                    <select
                      aria-label={field.label}
                      value={String(value)}
                      onChange={(event) => setValue(field, event.target.value)}
                    >
                      <option value="">Select…</option>
                      {field.options.map((option) => (
                        <option key={option}>{option}</option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      aria-label={field.label}
                      style={{ textAlign: report.styles[field.id]?.alignment ?? field.alignment }}
                      aria-invalid={calcProblemIds.has(field.id)}
                      type={
                        field.kind === "number"
                          ? "number"
                          : field.kind === "date"
                            ? "date"
                            : field.kind === "time"
                              ? "time"
                              : "text"
                      }
                      step={field.kind === "number" ? "any" : undefined}
                      value={String(value)}
                      list={
                        field.role === "company"
                          ? `companies-${field.id}`
                          : undefined
                      }
                      onChange={(event) => setValue(field, event.target.value)}
                    />
                  )}
                  {field.role === "company" && (
                    <datalist id={`companies-${field.id}`}>
                      {companies
                        .filter((name) =>
                          name
                            .toLowerCase()
                            .startsWith(String(value).trim().toLowerCase()),
                        )
                        .map((name) => (
                          <option key={name} value={name} />
                        ))}
                    </datalist>
                  )}
                </label>
              );
            },
          )}
        </aside>
        <section className="template-preview-pane">
          {!sandbox && <p aria-live="polite" data-autosave-status>{saveStatus}</p>}
          <ReportPreview
            definition={template.definition}
            report={report}
            onChange={setReport}
            background={
              sandbox?.blank ||
              `${templateApiBase()}${base}/background?revision_id=${template.revision_id}`
            }
            layers={preview}
            busy={previewBusy}
            error={previewError}
            onRetry={() => {
              assets.current = null;
              setPreviewRetry((value) => value + 1);
            }}
            onDragState={(active) => {
              if (dragHistory.current.active !== active)
                dragHistory.current = { active, recorded: false };
              setDragging(active);
            }}
            onImage={(id, file) => void attach(id, file)}
            onExtraction={dropExtraction}
            activeField={selectedField}
            onActiveField={(id) => {
              setSelectedField(id);
              revealSidebarField(workspace.current, id);
            }}
            onValue={setValue}
          />
        </section>
      </ResizableReportWorkspace>
      <ReportTitleRequired
        open={titleRequired}
        onOpenChange={setTitleRequired}
        onAddTitle={() => {
          titleInput.current?.scrollIntoView({ block: "nearest" });
          titleInput.current?.focus();
        }}
      />
      {notice && (
        <div className="feedback-toast" role="status" aria-live="polite">
          {typeof notice === "string" ? notice : (
            <>
              <p>{notice.message}</p>
              {!!notice.fields?.length && (
                <div className="missing-field-cards" role="list" aria-label="Blank fields">
                  {notice.fields.map((label, index) => (
                    <div className="missing-field-card" role="listitem" key={`${index}-${label}`}>
                      {label}
                    </div>
                  ))}
                </div>
              )}
              {notice.error && (
                <Button className="mt-3" size="sm" variant="outline" onClick={() => setNotice("")}>
                  Dismiss
                </Button>
              )}
            </>
          )}
        </div>
      )}
      <AlertDialog
        open={configurationDialog}
        onOpenChange={setConfigurationDialog}
      >
        <AlertDialogContent
          className="report-configuration-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            saveButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              Use this configuration for future reports?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Save these font sizes and field positions/sizes as the defaults
              for all future reports using this template? Current report values,
              photos, shapes, font families and colours will NOT be used.
              Existing saved reports stay unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="outline"
              disabled={manualSaving}
              onClick={() => void save(false)}
            >
              Save draft only
            </Button>
            <Button disabled={manualSaving} onClick={() => void save(true)}>
              Save draft and future configuration
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            resetButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Reset report?</AlertDialogTitle>
            <AlertDialogDescription>
              This clears the current fields, photos, annotations, and layout
              changes. You can undo this reset. Your saved draft changes
              only when you save or edit again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button onClick={reset}>Reset report</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {cropImage && (
        <ImageExtraction
          file={cropImage.file}
          onCancel={() => setCropImage(null)}
          onComplete={(name, region, text) => {
            const item: Extraction = {
              id: createId(),
              image_field: cropImage.fieldId,
              name,
              region,
              target_field: null,
            };
            setReport((current) => ({
              ...current,
              extractions: [...current.extractions, item],
              extraction_values: {
                ...current.extraction_values,
                [item.id]: text,
              },
              readings_confirmed: {
                ...current.readings_confirmed,
                [cropImage.fieldId]: false,
              },
            }));
            setCropImage(null);
            setNotice(
              text
                ? "Drag the extracted item onto a field to fill its value."
                : "No text was read in that area. Remove the item and select it again, or type the value.",
            );
          }}
        />
      )}
    </main>
  );
}
