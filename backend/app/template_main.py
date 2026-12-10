"""Shared service for all user-uploaded report templates."""

import json
import asyncio
import logging
import base64
import os
import re
import unicodedata
from typing import Literal
from urllib.parse import quote
from secrets import compare_digest
from contextlib import asynccontextmanager, suppress
from io import BytesIO
from uuid import uuid4

from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, JSONResponse
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session, defer
from starlette.concurrency import run_in_threadpool

from .template_database import (
    Draft,
    DraftDeletion,
    DraftImage,
    DraftRevision,
    Template,
    TemplateArchive,
    TemplateRevision,
    TemplateSource,
    WordDocument,
    engine,
    get_db,
    now,
    utc_iso,
)
from .template_models import TemplateDefinition, TemplateReport, resolved_values, template_defaults
from .template_pdf import analyze_pdf, clean_pdf, generate_pdf, generate_field_layers, inspect_pdf
from .table_detection import ScannedLayout, refine_table_layout
from .report_configuration import FutureConfiguration
from . import template_versions as versions
from . import preview_assets
from .deployment import is_cloud, validate_environment
from .migrations import upgrade_database, check_database
from .word_conversion import docx_to_pdf, ConverterUnavailable, DOCX_MIME
from .template_word import generate_docx
from . import application_access as access
from . import draft_trash
from . import google_auth
from . import onlyoffice


ReportFormat = Literal["pdf", "docx", "original"]
RenderMode = Literal[ReportFormat, "preview-pdf", "preview-layers"]


async def cleanup_deleted_drafts():
    while True:
        await asyncio.sleep(draft_trash.CLEANUP_INTERVAL_SECONDS)
        try:
            await run_in_threadpool(draft_trash.cleanup_once)
        except Exception:
            # Never log database URLs, credentials or document payloads.
            logging.getLogger(__name__).warning("Draft retention cleanup failed; retrying next interval")


@asynccontextmanager
async def lifespan(_app):
    validate_environment()
    access.validate_settings()
    if os.environ.get("TEMPLATE_MIGRATE_ON_START", "true").lower() == "true":
        upgrade_database()
    else:
        check_database()
    with Session(engine()) as db:
        versions.bootstrap(db)
        onlyoffice.purge_expired(db)
        db.commit()
    await run_in_threadpool(draft_trash.cleanup_once)
    cleanup = asyncio.create_task(cleanup_deleted_drafts())
    try:
        yield
    finally:
        cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup


app = FastAPI(
    title="Shared PDF Template Service",
    lifespan=lifespan,
    docs_url=None if is_cloud() or os.environ.get("TEMPLATE_ACCESS_MODE") == "google" else "/docs",
    redoc_url=None if is_cloud() or os.environ.get("TEMPLATE_ACCESS_MODE") == "google" else "/redoc",
    openapi_url=None if is_cloud() or os.environ.get("TEMPLATE_ACCESS_MODE") == "google" else "/openapi.json",
)
app.include_router(access.router)
app.include_router(google_auth.router)
app.include_router(onlyoffice.router)


@app.middleware("http")
async def cloud_service_auth(request, call_next):
    # Only the headless converter's expiring source GET uses a signed link
    # rather than a browser session. No native-editor callbacks are exposed.
    word_bridge = onlyoffice.bridge_request(request)
    if is_cloud() and not word_bridge:
        expected = os.environ.get("TEMPLATE_SERVICE_TOKEN", "")
        supplied = request.headers.get("X-Template-Service-Token", "")
        if len(expected) < 32 or not compare_digest(supplied.encode(), expected.encode()):
            return JSONResponse({"detail": "Service authentication required"}, status_code=401, headers={"Cache-Control": "no-store"})
    try:
        if not word_bridge and request.url.path not in {"/api/health", *google_auth.PUBLIC_PATHS} and request.method != "OPTIONS":
            user = await run_in_threadpool(access.identity, request)
            request.state.application_user = user
            if access.protected() and request.method not in {"GET", "HEAD", "OPTIONS"}:
                if user["role"] == "viewer":
                    raise HTTPException(403, "Viewers cannot change templates or reports")
                origin = request.headers.get("Origin")
                if request.headers.get("Sec-Fetch-Site") == "cross-site" or origin != google_auth.public_origin():
                    raise HTTPException(403, "Cross-site writes are not allowed")
        elif request.url.path in google_auth.PUBLIC_PATHS:
            access.validate_settings()
    except HTTPException as error:
        response = JSONResponse({"detail": error.detail}, status_code=error.status_code)
    except ValueError:
        response = JSONResponse({"detail": "Application access is not configured"}, status_code=503)
    else:
        response = await call_next(request)
    if os.environ.get("TEMPLATE_ACCESS_MODE") == "google" or is_cloud():
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
    return response


# CORS wraps authentication too, so localhost clients can read 401/403 responses.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.environ["TEMPLATE_PUBLIC_ORIGIN"]] if os.environ.get("TEMPLATE_ACCESS_MODE") == "google" and os.environ.get("TEMPLATE_PUBLIC_ORIGIN") else [],
    allow_origin_regex=None if is_cloud() or os.environ.get("TEMPLATE_ACCESS_MODE") == "google" else r"^https?://(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Content-Type"],
    expose_headers=["Content-Disposition"],
)


def without_nul(value):
    """PostgreSQL text and JSONB cannot store NUL characters."""
    if isinstance(value, str):
        return value.replace("\x00", "")
    if isinstance(value, list):
        return [without_nul(item) for item in value]
    if isinstance(value, dict):
        return {without_nul(key): without_nul(item) for key, item in value.items()}
    return value


def validation_message(error: ValidationError):
    messages = []
    for item in error.errors():
        location = ".".join(str(part) for part in item["loc"])
        message = item["msg"].removeprefix("Value error, ")
        messages.append(f"{location}: {message}" if location else message)
    return "; ".join(messages)


def parse(model, payload):
    try:
        return model.model_validate(without_nul(json.loads(payload)))
    except ValidationError as error:
        raise HTTPException(422, validation_message(error)) from error
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error


def title_required(title):
    title = without_nul(title).strip()
    if not title or len(title) > 100:
        raise HTTPException(422, "Enter a title of between 1 and 100 characters")
    return title


async def read_pdf(file):
    payload = await file.read(20 * 1024 * 1024 + 1)
    if len(payload) > 20 * 1024 * 1024:
        raise HTTPException(413, "PDF exceeds the 20 MB limit")
    if not payload.startswith(b"%PDF-"):
        raise HTTPException(
            415, "Upload a PDF file, including Excel sheets exported as PDF"
        )
    return payload


async def read_template(file, reference_pdf=None):
    payload = await file.read(20 * 1024 * 1024 + 1)
    if len(payload) > 20 * 1024 * 1024:
        raise HTTPException(413, "Document exceeds the 20 MB limit")
    if not payload:
        raise HTTPException(422, "The file is empty. Choose the document again.")
    name = (file.filename or "template.pdf").replace("\\", "/").rsplit("/", 1)[-1]
    extension = os.path.splitext(name)[1][:20]
    filename = name if len(name) <= 255 else name[: 255 - len(extension)] + extension
    if payload.startswith(b"%PDF-"):
        if reference_pdf is not None:
            raise HTTPException(422, "A reference PDF can only accompany a Word document")
        return "pdf", payload, payload, filename
    if not filename.lower().endswith(".docx"):
        raise HTTPException(415, "Upload a PDF or Word .docx document. Save older .doc files as .docx first.")
    try:
        if reference_pdf is not None:
            from .word_conversion import validate_docx
            validate_docx(payload)
            converted = await read_pdf(reference_pdf)
            await run_in_threadpool(inspect_pdf, converted)
        else:
            converted = await run_in_threadpool(docx_to_pdf, payload)
    except ConverterUnavailable as error:
        raise HTTPException(503, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return "docx", payload, converted, filename


def source_info(db, revision):
    record = db.execute(select(TemplateSource.format, TemplateSource.filename).where(TemplateSource.revision_id == revision.id)).first()
    return {"source_format": record.format if record else "pdf", "source_filename": record.filename if record else "template.pdf"}


def retain_source(db, revision, kind, payload, filename):
    record = db.get(TemplateSource, revision.id)
    if record is None:
        record = TemplateSource(revision_id=revision.id)
        db.add(record)
    record.format, record.payload, record.filename = kind, payload, filename


def document_response(payload, kind, title):
    decomposed = unicodedata.normalize("NFKD", title)
    fallback = re.sub(r"[^A-Za-z0-9 ._-]", "", decomposed).strip() or "Report"
    disposition = f'attachment; filename="{fallback}.{kind}"'
    full = re.sub(r'[\x00-\x1f\x7f"\\/:*?<>|]', "", title).strip() or "Report"
    if full != fallback:
        disposition += f"; filename*=UTF-8''{quote(f'{full}.{kind}', safe='', errors='replace')}"
    return Response(payload, media_type=DOCX_MIME if kind == "docx" else "application/pdf",
                    headers={"Cache-Control": "no-store", "Content-Disposition": disposition})


def template_or_404(db, template_id):
    template = db.get(
        Template,
        template_id,
        options=[
            defer(Template.source_pdf),
            defer(Template.blank_pdf),
            defer(Template.thumbnail),
        ],
    )
    if template is None:
        raise HTTPException(404, "Template not found")
    return template


def draft_or_404(db, template_id, draft_id):
    draft = db.get(Draft, draft_id)
    if draft is None or draft.template_id != template_id or db.get(DraftDeletion, draft_id):
        raise HTTPException(404, "Draft not found")
    return draft


def summary(template):
    return {
        "id": template.id,
        "title": template.title,
        "created_at": utc_iso(template.created_at),
        "page_count": 0 if onlyoffice.native(template) else len(template.definition["pages"]),
        "editor_kind": "native-docx" if onlyoffice.native(template) else "pdf",
        "field_count": len(template.definition["fields"]),
    }


def revision_detail(db, template, revision):
    return {
        **summary(template),
        **source_info(db, revision),
        "definition": revision.definition,
        "revision_id": revision.id,
        "revision_number": revision.number,
        "archived": db.get(TemplateArchive, template.id) is not None,
    }


def require_active(db, template):
    if db.get(TemplateArchive, template.id):
        raise HTTPException(
            409, "This template is archived. Existing reports are still available."
        )


def draft_summary(draft, definition):
    roles = {field.role: field.id for field in definition.fields if field.role}
    values = draft.form.get("values", {})
    return {
        "id": draft.id,
        "title": draft.title,
        "company": values.get(roles.get("company"), ""),
        "report_date": values.get(roles.get("report_date"), ""),
        "created_at": utc_iso(draft.created_at),
        "updated_at": utc_iso(draft.updated_at),
    }


def draft_definitions(db, template, drafts):
    """Each draft's pinned definition, loading shared revisions once."""
    bound = dict(db.execute(
        select(DraftRevision.draft_id, DraftRevision.revision_id)
        .where(DraftRevision.draft_id.in_([draft.id for draft in drafts]))
    ).all())
    loaded, result = {}, {}
    for draft in drafts:
        revision_id = bound.get(draft.id) or versions.for_draft(db, template, draft).id
        if revision_id not in loaded:
            revision = versions.resolve(db, template, revision_id)
            loaded[revision_id] = TemplateDefinition.model_validate(revision.definition)
        result[draft.id] = loaded[revision_id]
    return result


def draft_detail(db, draft, definition):
    images = db.execute(
        select(DraftImage.field_id, DraftImage.filename, DraftImage.media_type)
        .where(DraftImage.draft_id == draft.id)
    ).all()
    return {
        **draft_summary(draft, definition),
        "form": draft.form,
        "revision_id": db.get(DraftRevision, draft.id).revision_id,
        "images": [
            {
                "field_id": image.field_id,
                "filename": image.filename,
                "media_type": image.media_type,
            }
            for image in images
        ],
    }


def image_media_type(payload, label):
    try:
        with Image.open(BytesIO(payload)) as image:
            # Many phone and thermal cameras write multi-picture JPEGs, reported as MPO.
            kind = "JPEG" if image.format == "MPO" else image.format
            if kind not in {"PNG", "JPEG", "WEBP"}:
                raise HTTPException(415, f"{label}: use JPEG, PNG, or WebP images")
            image.verify()
        # verify() does not read JPEG pixel data, so decode to catch truncated files.
        with Image.open(BytesIO(payload)) as image:
            image.load()
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError, Image.DecompressionBombError) as error:
        raise HTTPException(415, f"{label}: the uploaded image is invalid or incomplete") from error
    return Image.MIME[kind]


async def image_uploads(definition, uploads, image_fields):
    try:
        keys = json.loads(image_fields)
    except ValueError as error:
        raise HTTPException(422, "Image field IDs must be a JSON list") from error
    if not isinstance(keys, list) or any(not isinstance(key, str) for key in keys):
        raise HTTPException(422, "Image field IDs must be a JSON list of strings")
    if len(keys) != len(uploads) or len(set(keys)) != len(keys):
        raise HTTPException(422, "Each uploaded image must have a unique field ID")
    allowed = {field.id: field.label for field in definition.fields if field.kind == "image"}
    result, total = {}, 0
    for key, upload in zip(keys, uploads):
        if key not in allowed:
            raise HTTPException(422, "Image box does not belong to this template")
        payload = await upload.read(12 * 1024 * 1024 + 1)
        total += len(payload)
        if len(payload) > 12 * 1024 * 1024 or total > 64 * 1024 * 1024:
            raise HTTPException(
                413, "Images must be at most 12 MB each and 64 MB in total"
            )
        media_type = await run_in_threadpool(image_media_type, payload, allowed[key])
        result[key] = (payload, (upload.filename or "image")[:255], media_type)
    return result


@app.get("/api/health")
def health(db: Session = Depends(get_db)):
    db.execute(text("SELECT 1"))
    return {"status": "ok"}


@app.post("/api/templates/analyze")
async def analyze(pdf: UploadFile = File(...), reference_pdf: UploadFile | None = File(None)):
    kind, _, payload, _ = await read_template(pdf, reference_pdf)
    try:
        result = await run_in_threadpool(analyze_pdf, payload)
        return {**result, "source_format": kind, "render_pdf": base64.b64encode(payload).decode() if kind == "docx" else None}
    except Exception as error:
        raise HTTPException(422, str(error) or "Could not analyze PDF") from error


@app.post("/api/templates/analyze-scanned-layout")
def analyze_scanned_layout(layout: ScannedLayout):
    if any(not (0 <= l < r <= layout.size.width and 0 <= t < b <= layout.size.height)
           for l, t, r, b in layout.cells):
        raise HTTPException(422, "Scanned cells must stay inside the page")
    if any(not (0 <= w.x0 < w.x1 <= layout.size.width and 0 <= w.top < w.bottom <= layout.size.height)
           for w in layout.words):
        raise HTTPException(422, "Scanned words must stay inside the page")
    words = [word.model_dump() for word in layout.words]
    unique = []
    for cell in sorted(layout.cells, key=lambda c: (c[2]-c[0])*(c[3]-c[1])):
        if not any(all(abs(a-b) <= 2 for a, b in zip(cell, other)) for other in unique):
            unique.append(cell)
    cells, fields = refine_table_layout(unique, words, layout.page, layout.size, layout.shaded)
    return {"cells": cells, "fields": [field.model_dump(mode="json") for field in fields]}


@app.post("/api/templates/review")
async def review(pdf: UploadFile = File(...), definition_json: str = Form(...), reference_pdf: UploadFile | None = File(None)):
    definition = parse(TemplateDefinition, definition_json)
    try:
        _, _, source, _ = await read_template(pdf, reference_pdf)
        blank, _ = await run_in_threadpool(clean_pdf, source, definition)
        return Response(
            blank, media_type="application/pdf", headers={"Cache-Control": "no-store"}
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@app.post("/api/templates")
async def create_template(
    pdf: UploadFile = File(...),
    reference_pdf: UploadFile | None = File(None),
    definition_json: str = Form(...),
    title: str = Form(...),
    reviewed: bool = Form(False),
    db: Session = Depends(get_db),
):
    title = title_required(title)
    definition = parse(TemplateDefinition, definition_json)
    if not definition.fields:
        raise HTTPException(
            422, "Review the template and add at least one field before saving"
        )
    kind, original, source, filename = await read_template(pdf, reference_pdf)
    try:
        blank, thumbnail = await run_in_threadpool(clean_pdf, source, definition)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    # Sample values are review hints, never defaults for future reports.
    for field in definition.fields:
        field.suggested_value = ""
    template = Template(
        id=str(uuid4()),
        title=title,
        definition=definition.model_dump(mode="json"),
        source_pdf=source,
        blank_pdf=blank,
        thumbnail=thumbnail,
    )
    db.add(template)
    db.flush()
    revision = versions.snapshot(db, template, 1)
    retain_source(db, revision, kind, original, filename)
    db.commit()
    db.refresh(template)
    return revision_detail(db, template, revision)


@app.post("/api/template-try-report")
async def try_report(
    pdf: UploadFile = File(...),
    definition_json: str = Form(...),
    report_json: str = Form(...),
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
):
    """A stateless report trial: validation/rendering only, never a database write."""
    definition = parse(TemplateDefinition, definition_json)
    report = parse(TemplateReport, report_json)
    uploaded = await image_uploads(definition, images, image_fields)
    try:
        pages = await run_in_threadpool(inspect_pdf, await read_pdf(pdf))
        if len(pages) != len(definition.pages):
            raise ValueError("The preview PDF and template pages do not match")
        result = await run_in_threadpool(
            generate_field_layers,
            definition,
            report,
            {key: item[0] for key, item in uploaded.items()},
        )
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@app.post("/api/templates/{template_id}/report-defaults")
def save_report_defaults(
    template_id: str, payload: FutureConfiguration, db: Session = Depends(get_db)
):
    template = db.scalar(
        select(Template).where(Template.id == template_id).with_for_update()
    )
    if template is None:
        raise HTTPException(404, "Template not found")
    require_active(db, template)
    if onlyoffice.native(template):
        raise HTTPException(409, "Open this template to restore the field-box editor first")
    previous = versions.latest_revision(db, template)
    if payload.expected_revision_id != previous.id:
        raise HTTPException(
            409,
            "The template changed. Draft saved; open the latest template before changing future defaults.",
        )
    definition = TemplateDefinition.model_validate(previous.definition)
    fields = {field.id: field for field in definition.fields}
    if (set(payload.layout) | set(payload.font_sizes)) - fields.keys():
        raise HTTPException(422, "Configuration references an unknown field")
    for key, box in payload.layout.items():
        if box.page >= len(definition.pages):
            raise HTTPException(422, "Configuration references a missing page")
        for name, value in box.model_dump().items():
            setattr(fields[key], name, value)
    for key, size in payload.font_sizes.items():
        fields[key].font_size = size
    for field in definition.fields:
        field.suggested_value = ""
    for draft in db.scalars(select(Draft).where(Draft.template_id == template_id)):
        versions.for_draft(db, template, draft)
    template.definition = TemplateDefinition.model_validate(
        definition.model_dump()
    ).model_dump(mode="json")
    revision = versions.snapshot(db, template, previous.number + 1)
    db.commit()
    return revision_detail(db, template, revision)


@app.get("/api/templates/{template_id}/drafts/{draft_id}/pdf")
@app.get("/api/templates/{template_id}/drafts/{draft_id}/download")
async def download_draft_pdf(
    template_id: str, draft_id: str, db: Session = Depends(get_db),
    output_format: ReportFormat = Query("pdf", alias="format"),
):
    template = template_or_404(db, template_id)
    draft = draft_or_404(db, template_id, draft_id)
    if onlyoffice.native(template):
        kind = "docx" if output_format == "original" else output_format
        saved = db.get(WordDocument, draft.id)
        if saved is None:
            raise HTTPException(404, "Saved Word report not found")
        try:
            payload = saved.payload if kind == "docx" else await run_in_threadpool(docx_to_pdf, saved.payload)
        except ConverterUnavailable as error:
            raise HTTPException(503, str(error)) from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        return document_response(payload, kind, draft.title)
    revision = versions.for_draft(db, template, draft)
    report = TemplateReport.model_validate(draft.form)
    images = {
        item.field_id: item.payload
        for item in db.scalars(
            select(DraftImage).where(DraftImage.draft_id == draft_id)
        )
    }
    db.commit()
    kind = source_info(db, revision)["source_format"] if output_format == "original" else output_format
    try:
        pdf = await run_in_threadpool(
            generate_docx if kind == "docx" else generate_pdf,
            revision.blank_pdf,
            TemplateDefinition.model_validate(revision.definition),
            report,
            images,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return document_response(pdf, kind, draft.title)


@app.get("/api/templates")
def templates(archived: bool = False, db: Session = Depends(get_db)):
    is_archived = Template.id.in_(select(TemplateArchive.template_id))
    return {
        "templates": [
            {**summary(t), "archived": archived}
            for t in db.scalars(
                select(Template)
                .options(
                    defer(Template.source_pdf),
                    defer(Template.blank_pdf),
                    defer(Template.thumbnail),
                )
                .where(is_archived if archived else ~is_archived)
                .order_by(Template.created_at.desc())
            )
        ]
    }


@app.get("/api/templates/{template_id}")
def detail(
    template_id: str,
    draft_id: str | None = None,
    revision_id: str | None = None,
    db: Session = Depends(get_db),
):
    template = template_or_404(db, template_id)
    revision = (
        versions.for_draft(db, template, draft_or_404(db, template_id, draft_id))
        if draft_id
        else versions.resolve(db, template, revision_id)
    )
    db.commit()
    return revision_detail(db, template, revision)


def editable_template(db, template_id, expected_revision_id, *, lock=False):
    query = select(Template).where(Template.id == template_id)
    if lock:
        query = query.with_for_update()
    else:
        query = query.options(defer(Template.source_pdf), defer(Template.blank_pdf), defer(Template.thumbnail))
    template = db.scalar(query)
    if template is None:
        raise HTTPException(404, "Template not found")
    require_active(db, template)
    if onlyoffice.native(template):
        raise HTTPException(409, "Restore this Word template to the field-box editor first")
    previous = versions.latest_revision(db, template)
    if previous.id != expected_revision_id:
        raise HTTPException(409, "This template changed in another editor. Reload before saving.")
    return template, previous


@app.put("/api/templates/{template_id}")
async def edit_template(
    template_id: str,
    definition_json: str = Form(...),
    title: str = Form(...),
    reviewed: bool = Form(False),
    expected_revision_id: str = Form(...),
    pdf: UploadFile | None = File(None),
    reference_pdf: UploadFile | None = File(None),
    db: Session = Depends(get_db),
):
    editable_template(db, template_id, expected_revision_id)
    title = title_required(title)
    definition = parse(TemplateDefinition, definition_json)
    if not definition.fields:
        raise HTTPException(422, "Review the template before saving")
    if reference_pdf is not None and pdf is None:
        raise HTTPException(422, "Upload the original Word document with its reference PDF")
    stored_source = None if pdf else db.scalar(select(Template.source_pdf).where(Template.id == template_id))
    # A row lock held across an await would block the event loop on a second save.
    db.commit()
    uploaded_source = await read_template(pdf, reference_pdf) if pdf else None
    source = uploaded_source[2] if uploaded_source else stored_source
    try:
        blank, thumbnail = await run_in_threadpool(clean_pdf, source, definition)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    template, previous = editable_template(db, template_id, expected_revision_id, lock=True)
    # Pin every existing draft before changing the current template.
    for draft in db.scalars(select(Draft).where(Draft.template_id == template.id)):
        versions.for_draft(db, template, draft)
    for field in definition.fields:
        field.suggested_value = ""
    template.title = title
    template.definition, template.source_pdf = (
        definition.model_dump(mode="json"),
        source,
    )
    template.blank_pdf, template.thumbnail = blank, thumbnail
    revision = versions.snapshot(db, template, previous.number + 1)
    if uploaded_source:
        kind, original, _, filename = uploaded_source
        retain_source(db, revision, kind, original, filename)
    db.commit()
    return revision_detail(db, template, revision)


def restorable_word_payload(db, template):
    require_active(db, template)
    # Do not silently flatten or overwrite a user's native draft edits.
    if db.scalar(select(Draft.id).where(Draft.template_id == template.id).limit(1)):
        raise HTTPException(409, "This Word template has saved Word drafts. Download/back up those reports before migrating; no records were changed.")
    saved = db.get(WordDocument, template.id)
    if saved is None:
        raise HTTPException(404, "Original Word document not found")
    return saved.payload


@app.post("/api/templates/{template_id}/restore-overlay")
async def restore_word_overlay(template_id: str, db: Session = Depends(get_db)):
    """Keep the native trial's original bytes/revision and create a field-box revision."""
    template = template_or_404(db, template_id)
    if not onlyoffice.native(template):
        return revision_detail(db, template, versions.latest_revision(db, template))
    payload = restorable_word_payload(db, template)
    db.commit()
    try:
        source = await run_in_threadpool(docx_to_pdf, payload)
        detected = await run_in_threadpool(analyze_pdf, source)
        definition = TemplateDefinition.model_validate(detected["definition"])
        blank, thumbnail = await run_in_threadpool(clean_pdf, source, definition)
    except ConverterUnavailable as error:
        raise HTTPException(503, str(error)) from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    template = db.scalar(select(Template).where(Template.id == template_id).with_for_update())
    if template is None:
        raise HTTPException(404, "Template not found")
    if not onlyoffice.native(template):
        return revision_detail(db, template, versions.latest_revision(db, template))
    payload = restorable_word_payload(db, template)
    previous = versions.latest_revision(db, template)
    template.source_pdf, template.blank_pdf, template.thumbnail = source, blank, thumbnail
    template.definition = definition.model_dump(mode="json")
    revision = versions.snapshot(db, template, previous.number + 1)
    source_row = db.get(TemplateSource, revision.id)
    if source_row:
        source_row.payload = payload
    else:
        retain_source(db, revision, "docx", payload, "template.docx")
    db.commit()
    return revision_detail(db, template, revision)


@app.delete("/api/templates/{template_id}")
def archive_template(template_id: str, db: Session = Depends(get_db)):
    template_or_404(db, template_id)
    if not db.get(TemplateArchive, template_id):
        db.add(TemplateArchive(template_id=template_id))
        db.commit()
    return Response(status_code=204)


@app.post("/api/templates/{template_id}/restore")
def restore_template(template_id: str, db: Session = Depends(get_db)):
    template_or_404(db, template_id)
    archived = db.get(TemplateArchive, template_id)
    if archived:
        db.delete(archived)
        db.commit()
    return {"status": "restored"}


@app.delete("/api/templates/{template_id}/permanent", status_code=204)
def delete_archived_template(template_id: str, confirmed: bool = False, db: Session = Depends(get_db)):
    template = db.scalar(select(Template).where(Template.id == template_id).with_for_update())
    if template is None:
        raise HTTPException(404, "Template not found")
    if not confirmed or not db.get(TemplateArchive, template_id):
        raise HTTPException(409, "Archive the template and confirm permanent deletion first. Back up reports before deleting.")
    draft_ids = select(Draft.id).where(Draft.template_id == template_id)
    db.execute(delete(WordDocument).where(WordDocument.template_id == template_id))
    db.execute(delete(DraftImage).where(DraftImage.draft_id.in_(draft_ids)))
    db.execute(delete(DraftRevision).where(DraftRevision.draft_id.in_(draft_ids)))
    db.execute(delete(DraftDeletion).where(DraftDeletion.draft_id.in_(draft_ids)))
    db.execute(delete(Draft).where(Draft.template_id == template_id))
    db.execute(delete(TemplateSource).where(TemplateSource.revision_id.in_(select(TemplateRevision.id).where(TemplateRevision.template_id == template_id))))
    db.execute(delete(TemplateRevision).where(TemplateRevision.template_id == template_id))
    db.execute(delete(TemplateArchive).where(TemplateArchive.template_id == template_id))
    db.delete(template)
    db.commit()
    preview_assets.discard_template(template_id)
    return Response(status_code=204)


@app.get("/api/templates/{template_id}/source")
def source(template_id: str, db: Session = Depends(get_db)):
    if onlyoffice.native(template_or_404(db, template_id)):
        raise HTTPException(409, "Open the template to restore its overlay background first")
    return Response(
        template_or_404(db, template_id).source_pdf, media_type="application/pdf"
    )


@app.get("/api/templates/{template_id}/original")
def original_source(template_id: str, revision_id: str | None = None, db: Session = Depends(get_db)):
    template = template_or_404(db, template_id)
    revision = versions.resolve(db, template, revision_id)
    record = db.get(TemplateSource, revision.id)
    db.commit()
    return document_response(record.payload if record else revision.source_pdf,
                             record.format if record else "pdf", template.title + "-original")


class TitleUpdate(BaseModel):
    title: str = Field(min_length=1, max_length=100)


@app.patch("/api/templates/{template_id}")
def rename_template(
    template_id: str, update: TitleUpdate, db: Session = Depends(get_db)
):
    template = template_or_404(db, template_id)
    template.title = title_required(update.title)
    db.commit()
    return summary(template)


@app.get("/api/templates/{template_id}/thumbnail")
def thumbnail(template_id: str, db: Session = Depends(get_db)):
    return Response(template_or_404(db, template_id).thumbnail, media_type="image/png")


@app.get("/api/templates/{template_id}/background")
def background(
    template_id: str, revision_id: str | None = None, db: Session = Depends(get_db)
):
    template = template_or_404(db, template_id)
    if onlyoffice.native(template):
        raise HTTPException(409, "Open the template to restore its overlay background first")
    revision = versions.resolve(db, template, revision_id)
    db.commit()
    return Response(revision.blank_pdf, media_type="application/pdf")


@app.get("/api/templates/{template_id}/blank-word")
def blank_word(template_id: str, db: Session = Depends(get_db)):
    template = template_or_404(db, template_id)
    if onlyoffice.native(template):
        raise HTTPException(409, "Open the template to restore its overlay background first")
    revision = versions.resolve(db, template, None)
    db.commit()
    definition = TemplateDefinition.model_validate(revision.definition)
    # Explicit empty values, because omitted fields would print their template defaults.
    values = {field.id: "" for field in definition.fields if field.kind not in {"image", "checkbox"}}
    try:
        payload = generate_docx(revision.blank_pdf, definition, TemplateReport(title=template.title, values=values), {}, empty_fields=True)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    return document_response(payload, "docx", f"{template.title}-blank")


@app.get("/api/templates/{template_id}/drafts")
def drafts(template_id: str, db: Session = Depends(get_db)):
    template = template_or_404(db, template_id)
    draft_trash.purge_expired(db, template_id=template_id)
    rows = db.scalars(
        select(Draft)
        .where(Draft.template_id == template_id, ~Draft.id.in_(select(DraftDeletion.draft_id)))
        .order_by(Draft.updated_at.desc())
    ).all()
    definitions = draft_definitions(db, template, rows)
    result = {"drafts": [draft_summary(row, definitions[row.id]) for row in rows]}
    db.commit()
    return result


@app.get("/api/templates/{template_id}/deleted-drafts")
def deleted_drafts(template_id: str, request: Request, db: Session = Depends(get_db)):
    if request.state.application_user["role"] not in {"owner", "editor"}:
        raise HTTPException(403, "Editor access is required to view Recently Deleted")
    template = template_or_404(db, template_id)
    draft_trash.purge_expired(db, template_id=template_id)
    rows = db.execute(
        select(Draft, DraftDeletion)
        .join(DraftDeletion, DraftDeletion.draft_id == Draft.id)
        .where(Draft.template_id == template_id,
               DraftDeletion.deleted_at > draft_trash.utc_now() - draft_trash.RETENTION)
        .order_by(DraftDeletion.deleted_at.desc())
    ).all()
    definitions = draft_definitions(db, template, [draft for draft, _ in rows])
    result = {"drafts": [{
        **draft_summary(draft, definitions[draft.id]),
        "deleted_at": (draft_trash.expires_at(marker) - draft_trash.RETENTION).isoformat(),
        "expires_at": draft_trash.expires_at(marker).isoformat(),
    } for draft, marker in rows]}
    db.commit()
    return result


@app.post("/api/templates/{template_id}/drafts/{draft_id}/restore")
def restore_draft(template_id: str, draft_id: str, db: Session = Depends(get_db)):
    template = template_or_404(db, template_id)
    draft = db.scalar(select(Draft).where(Draft.id == draft_id, Draft.template_id == template_id).with_for_update())
    if draft is None:
        raise HTTPException(404, "Deleted draft not found")
    marker = db.get(DraftDeletion, draft_id)
    if marker is None:
        raise HTTPException(409, "This draft is not in Recently Deleted")
    if draft_trash.utc_now() >= draft_trash.expires_at(marker):
        raise HTTPException(404, "The 30-day restoration period has expired")
    db.delete(marker)
    definition = TemplateDefinition.model_validate(versions.for_draft(db, template, draft).definition)
    db.commit()
    return draft_summary(draft, definition)


@app.get("/api/templates/{template_id}/drafts/{draft_id}")
def get_draft(template_id: str, draft_id: str, db: Session = Depends(get_db)):
    template = template_or_404(db, template_id)
    draft = draft_or_404(db, template_id, draft_id)
    revision = versions.for_draft(db, template, draft)
    db.commit()
    return draft_detail(
        db, draft, TemplateDefinition.model_validate(revision.definition)
    )


@app.get("/api/templates/{template_id}/drafts/{draft_id}/images/{field_id}")
def get_image(
    template_id: str, draft_id: str, field_id: str, db: Session = Depends(get_db)
):
    draft_or_404(db, template_id, draft_id)
    image = db.get(DraftImage, (draft_id, field_id))
    if image is None:
        raise HTTPException(404, "Image not found")
    return Response(image.payload, media_type=image.media_type)


async def persist_draft(
    template_id, draft_id, report_json, images, image_fields, db, revision_id=None
):
    template = template_or_404(db, template_id)
    if onlyoffice.native(template):
        raise HTTPException(409, "Restore this template to the field-box editor first")
    existing = draft_or_404(db, template_id, draft_id) if draft_id else None
    if not existing:
        require_active(db, template)
    revision = (
        versions.for_draft(db, template, existing)
        if existing
        else versions.resolve(db, template, revision_id)
    )
    definition = TemplateDefinition.model_validate(revision.definition)
    report = parse(TemplateReport, report_json)
    report.title = title_required(report.title)
    if existing is None:
        report.values = {**template_defaults(definition), **report.values}
    try:
        report.validate_for(definition)
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    uploaded = await image_uploads(definition, images, image_fields)
    if draft_id:
        draft = draft_or_404(db, template_id, draft_id)
        db.execute(delete(DraftImage).where(DraftImage.draft_id == draft.id))
        # Replacing only photos changes no Draft column, so onupdate would not fire.
        draft.updated_at = now()
    else:
        draft = Draft(
            id=str(uuid4()), template_id=template_id, title=report.title, form={}
        )
        db.add(draft)
    draft.title, draft.form = report.title, report.model_dump(mode="json")
    db.flush()
    if not draft_id:
        db.add(DraftRevision(draft_id=draft.id, revision_id=revision.id))
    for key, (payload, filename, media_type) in uploaded.items():
        db.add(
            DraftImage(
                draft_id=draft.id,
                field_id=key,
                payload=payload,
                filename=filename,
                media_type=media_type,
            )
        )
    db.commit()
    db.refresh(draft)
    return draft_detail(db, draft, definition)


@app.post("/api/templates/{template_id}/drafts")
async def create_draft(
    template_id: str,
    report_json: str = Form(...),
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
    revision_id: str = Form(""),
    db: Session = Depends(get_db),
):
    return await persist_draft(
        template_id, None, report_json, images, image_fields, db, revision_id
    )


@app.put("/api/templates/{template_id}/drafts/{draft_id}")
async def update_draft(
    template_id: str,
    draft_id: str,
    report_json: str = Form(...),
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
    db: Session = Depends(get_db),
):
    return await persist_draft(
        template_id, draft_id, report_json, images, image_fields, db
    )


@app.patch("/api/templates/{template_id}/drafts/{draft_id}")
def rename_draft(
    template_id: str, draft_id: str, update: TitleUpdate, db: Session = Depends(get_db)
):
    draft = draft_or_404(db, template_id, draft_id)
    draft.title = title_required(update.title)
    draft.form = {**draft.form, "title": draft.title}
    db.commit()
    definition = TemplateDefinition.model_validate(
        versions.for_draft(db, template_or_404(db, template_id), draft).definition
    )
    return draft_summary(draft, definition)


@app.delete("/api/templates/{template_id}/drafts/{draft_id}")
def delete_draft(template_id: str, draft_id: str, db: Session = Depends(get_db)):
    draft = db.scalar(select(Draft).where(Draft.id == draft_id, Draft.template_id == template_id).with_for_update())
    if draft is None:
        raise HTTPException(404, "Draft not found")
    # Repeated DELETE must not extend the original retention deadline.
    if db.get(DraftDeletion, draft_id) is None:
        db.add(DraftDeletion(draft_id=draft_id, deleted_at=draft_trash.utc_now()))
    db.commit()
    return Response(status_code=204)


async def _render_report(
    template_id: str,
    report_json: str,
    images: list[UploadFile],
    image_fields: str,
    db: Session,
    *,
    mode: RenderMode,
    revision_id: str,
    asset_token: str = "",
) -> Response:
    template = template_or_404(db, template_id)
    if onlyoffice.native(template):
        raise HTTPException(409, "Restore this template to the field-box editor first")
    revision = versions.resolve(db, template, revision_id)
    definition = TemplateDefinition.model_validate(revision.definition)
    db.commit()
    report = parse(TemplateReport, report_json)
    try:
        report.validate_for(definition)
        resolved_values(definition, report)
    except (ValueError, TypeError) as error:
        raise HTTPException(422, str(error)) from error
    uploaded = await image_uploads(definition, images, image_fields)
    is_preview = mode in ("preview-pdf", "preview-layers")
    kind = "pdf" if is_preview else mode
    if kind == "original":
        kind = source_info(db, revision)["source_format"]
    if is_preview and asset_token:
        if uploaded:
            raise HTTPException(422, "Use cached or uploaded preview images, not both")
        uploaded = preview_assets.get(asset_token, template_id, revision.id)
    try:
        image_data = {key: item[0] for key, item in uploaded.items()}
        if mode == "preview-layers":
            result = await run_in_threadpool(generate_field_layers, definition, report, image_data)
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
        payload = await run_in_threadpool(
            generate_docx if kind == "docx" else generate_pdf,
            revision.blank_pdf,
            definition,
            report,
            image_data,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    if not is_preview:
        return document_response(payload, kind, report.title)
    return Response(payload, media_type="application/pdf", headers={"Cache-Control": "no-store"})


@app.post("/api/templates/{template_id}/preview")
async def preview(
    template_id: str,
    report_json: str = Form(...),
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
    revision_id: str = Form(""),
    asset_token: str = Form(""),
    layered: bool = Form(False),
    db: Session = Depends(get_db),
):
    return await _render_report(
        template_id,
        report_json,
        images,
        image_fields,
        db,
        mode="preview-layers" if layered else "preview-pdf",
        revision_id=revision_id,
        asset_token=asset_token,
    )


@app.post("/api/templates/{template_id}/preview-assets")
async def upload_preview_assets(
    template_id: str,
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
    revision_id: str = Form(""),
    db: Session = Depends(get_db),
):
    template = template_or_404(db, template_id)
    revision = versions.resolve(db, template, revision_id)
    definition = TemplateDefinition.model_validate(revision.definition)
    uploaded = await image_uploads(definition, images, image_fields)
    return {"token": preview_assets.put(template_id, revision.id, uploaded)}


@app.post("/api/templates/{template_id}/generate")
async def generate(
    template_id: str,
    report_json: str = Form(...),
    images: list[UploadFile] = File(default=[]),
    image_fields: str = Form("[]"),
    revision_id: str = Form(""),
    db: Session = Depends(get_db),
    output_format: ReportFormat = Query("pdf", alias="format"),
):
    return await _render_report(
        template_id, report_json, images, image_fields, db,
        mode=output_format, revision_id=revision_id,
    )
