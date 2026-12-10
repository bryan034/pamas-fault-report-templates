"""The shared uploaded-template service has its own database and engine."""

import os
from uuid import uuid4
from datetime import datetime, timezone

from sqlalchemy import (
    DateTime,
    ForeignKey,
    Integer,
    LargeBinary,
    String,
    UniqueConstraint,
    create_engine,
    event,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.engine import make_url
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column
from sqlalchemy.types import JSON


class Base(DeclarativeBase):
    pass


def now():
    return datetime.now(timezone.utc)


def utc_iso(value: datetime) -> str:
    # SQLite drops the offset; stored timestamps are UTC.
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


class Template(Base):
    __tablename__ = "templates"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    title: Mapped[str] = mapped_column(String(100))
    definition: Mapped[dict] = mapped_column(JSON().with_variant(JSONB, "postgresql"))
    source_pdf: Mapped[bytes] = mapped_column(LargeBinary)
    blank_pdf: Mapped[bytes] = mapped_column(LargeBinary)
    thumbnail: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class Draft(Base):
    __tablename__ = "template_drafts"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    template_id: Mapped[str] = mapped_column(ForeignKey("templates.id"), index=True)
    title: Mapped[str] = mapped_column(String(100))
    form: Mapped[dict] = mapped_column(JSON().with_variant(JSONB, "postgresql"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=now, onupdate=now
    )


class DraftImage(Base):
    __tablename__ = "template_draft_images"
    draft_id: Mapped[str] = mapped_column(
        ForeignKey("template_drafts.id"), primary_key=True
    )
    field_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    payload: Mapped[bytes] = mapped_column(LargeBinary)
    filename: Mapped[str] = mapped_column(String(255))
    media_type: Mapped[str] = mapped_column(String(40))


class DraftDeletion(Base):
    """Additive trash marker: keep the draft, images and revision for 30 days."""

    __tablename__ = "template_draft_deletions"
    draft_id: Mapped[str] = mapped_column(
        ForeignKey("template_drafts.id"), primary_key=True
    )
    deleted_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=now, index=True
    )


class TemplateRevision(Base):
    """Immutable PDF/schema snapshots. Added tables preserve existing installations."""

    __tablename__ = "template_revisions"
    __table_args__ = (
        UniqueConstraint(
            "template_id", "number", name="unique_template_revision_number"
        ),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    template_id: Mapped[str] = mapped_column(ForeignKey("templates.id"), index=True)
    number: Mapped[int] = mapped_column(Integer)
    definition: Mapped[dict] = mapped_column(JSON().with_variant(JSONB, "postgresql"))
    source_pdf: Mapped[bytes] = mapped_column(LargeBinary)
    blank_pdf: Mapped[bytes] = mapped_column(LargeBinary)
    thumbnail: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class DraftRevision(Base):
    __tablename__ = "template_draft_revisions"
    draft_id: Mapped[str] = mapped_column(
        ForeignKey("template_drafts.id"), primary_key=True
    )
    revision_id: Mapped[str] = mapped_column(ForeignKey("template_revisions.id"))


class TemplateSource(Base):
    """Original upload retained separately from the canonical editor PDF.

    Additive table: older PDF templates need no destructive column migration.
    Each source follows its immutable template revision.
    """

    __tablename__ = "template_sources"
    revision_id: Mapped[str] = mapped_column(
        ForeignKey("template_revisions.id"), primary_key=True
    )
    filename: Mapped[str] = mapped_column(String(255))
    format: Mapped[str] = mapped_column(String(8))
    payload: Mapped[bytes] = mapped_column(LargeBinary)


class TemplateArchive(Base):
    __tablename__ = "template_archives"
    template_id: Mapped[str] = mapped_column(
        ForeignKey("templates.id"), primary_key=True
    )
    archived_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class WordDocument(Base):
    """Retained trial DOCX copies for non-destructive overlay recovery/backup."""

    __tablename__ = "word_documents"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    template_id: Mapped[str] = mapped_column(ForeignKey("templates.id"), index=True)
    draft_id: Mapped[str | None] = mapped_column(
        ForeignKey("template_drafts.id"), unique=True, nullable=True
    )
    payload: Mapped[bytes] = mapped_column(LargeBinary)
    version: Mapped[int] = mapped_column(Integer, default=1)
    editor_key: Mapped[str] = mapped_column(String(64), default=lambda: uuid4().hex)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now, onupdate=now)


class WordConversionSource(Base):
    """Short-lived conversion inputs, shared across backend instances."""

    __tablename__ = "word_conversion_sources"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    payload: Mapped[bytes] = mapped_column(LargeBinary)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


_engine = None


def engine():
    global _engine
    if _engine is None:
        url = os.environ.get(
            "TEMPLATE_DATABASE_URL",
            "postgresql+psycopg://templates:templates@127.0.0.1:5434/templates",
        )
        _engine = create_engine(url, pool_pre_ping=True)
        if make_url(url).get_backend_name() == "sqlite":
            event.listen(_engine, "connect", configure_sqlite)
    return _engine


def configure_sqlite(connection, _record):
    """Match PostgreSQL's foreign-key checks; wait for, rather than fail on, a busy writer."""
    cursor = connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA busy_timeout=30000")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.close()


def get_db():
    with Session(engine()) as session:
        yield session
