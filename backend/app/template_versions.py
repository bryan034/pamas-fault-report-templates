"""Snapshot templates before edits and pin each draft to its original revision."""

from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.orm import aliased, defer, load_only

from .template_database import Draft, DraftRevision, Template, TemplateRevision, TemplateSource

_newer = aliased(TemplateRevision)
# A revision is kept only while it is its template's latest or a report (including
# one in Recently Deleted) is pinned to it; anything else is an unreachable copy.
SUPERSEDED = select(TemplateRevision.id).where(
    TemplateRevision.number < select(func.max(_newer.number))
    .where(_newer.template_id == TemplateRevision.template_id).scalar_subquery(),
    TemplateRevision.id.not_in(select(DraftRevision.revision_id)),
)


def latest_revision(db, template):
    revision = db.scalar(
        select(TemplateRevision)
        .options(
            defer(TemplateRevision.source_pdf),
            defer(TemplateRevision.blank_pdf),
            defer(TemplateRevision.thumbnail),
        )
        .where(TemplateRevision.template_id == template.id)
        .order_by(TemplateRevision.number.desc())
        .limit(1)
    )
    return revision or snapshot(db, template, 1)


def snapshot(db, template, number):
    previous = db.scalar(
        select(TemplateSource).join(TemplateRevision)
        .where(TemplateRevision.template_id == template.id)
        .order_by(TemplateRevision.number.desc()).limit(1)
    )
    revision = TemplateRevision(
        id=str(uuid4()),
        template_id=template.id,
        number=number,
        definition=template.definition,
        source_pdf=template.source_pdf,
        blank_pdf=template.blank_pdf,
        thumbnail=template.thumbnail,
    )
    db.add(revision)
    db.flush()
    if previous is not None:
        db.add(TemplateSource(revision_id=revision.id, filename=previous.filename,
                              format=previous.format, payload=previous.payload))
        db.flush()
    replaced = SUPERSEDED.where(TemplateRevision.template_id == template.id)
    db.execute(delete(TemplateSource).where(TemplateSource.revision_id.in_(replaced)))
    db.execute(delete(TemplateRevision).where(TemplateRevision.id.in_(replaced)))
    return revision


def for_draft(db, template, draft):
    binding = db.get(DraftRevision, draft.id)
    if binding:
        return resolve(db, template, binding.revision_id)
    revision = latest_revision(db, template)
    db.add(DraftRevision(draft_id=draft.id, revision_id=revision.id))
    db.flush()
    return revision


def resolve(db, template, revision_id=None):
    if not revision_id:
        return latest_revision(db, template)
    revision = db.get(
        TemplateRevision,
        revision_id,
        options=[
            defer(TemplateRevision.source_pdf),
            defer(TemplateRevision.blank_pdf),
            defer(TemplateRevision.thumbnail),
        ],
    )
    if revision is None or revision.template_id != template.id:
        raise HTTPException(404, "Template revision not found")
    return revision


def bootstrap(db):
    """Backfill missing revisions and bindings, never replacing existing bindings,
    then drop superseded copies left by earlier versions or purged reports."""
    missing_revisions = select(Template.id).where(
        ~select(TemplateRevision.id).where(TemplateRevision.template_id == Template.id).exists()
    )
    unbound_drafts = select(Draft.template_id).where(
        ~select(DraftRevision.draft_id).where(DraftRevision.draft_id == Draft.id).exists()
    )
    for template_id in db.scalars(missing_revisions.union(unbound_drafts)):
        template = db.get(
            Template,
            template_id,
            options=[
                defer(Template.source_pdf),
                defer(Template.blank_pdf),
                defer(Template.thumbnail),
            ],
        )
        latest_revision(db, template)
        for draft in db.scalars(
            select(Draft)
            .options(load_only(Draft.id, Draft.template_id))
            .where(Draft.template_id == template.id)
        ):
            for_draft(db, template, draft)
    db.execute(delete(TemplateSource).where(TemplateSource.revision_id.in_(SUPERSEDED)))
    db.execute(delete(TemplateRevision).where(TemplateRevision.id.in_(SUPERSEDED)))
    db.commit()
