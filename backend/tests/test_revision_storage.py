"""A new revision replaces the previous copy unless a saved report still uses it."""

import json

from sqlalchemy import select
from sqlalchemy.orm import Session

from test_audit import create_shared
from test_templates import definition
from app import template_database as data, template_versions


def edit(api, base, revision_id, title):
    result = api.put(base, data={"title": title, "reviewed": "true", "expected_revision_id": revision_id,
                                 "definition_json": json.dumps(definition().model_dump())})
    assert result.status_code == 200, result.text
    return result.json()["revision_id"]


def stored_revisions(template_id):
    with Session(data.engine()) as db:
        return set(db.scalars(select(data.TemplateRevision.id).where(data.TemplateRevision.template_id == template_id)))


def test_new_revision_replaces_unused_copies_and_keeps_report_revisions(api):
    base = create_shared(api)
    template_id = base.split("/")[-1]
    first = api.get(base).json()["revision_id"]
    second = edit(api, base, first, "Second")
    assert stored_revisions(template_id) == {second}

    report = api.post(base + "/drafts", data={"report_json": '{"title":"Pinned","values":{"company":"Acme"}}'}).json()
    third = edit(api, base, second, "Third")
    fourth = edit(api, base, third, "Fourth")
    assert stored_revisions(template_id) == {second, fourth}
    assert api.get(f"{base}?draft_id={report['id']}").json()["revision_id"] == second
    assert api.get(f"{base}/background?revision_id={second}").content.startswith(b"%PDF-")
    assert api.get(f"{base}/drafts/{report['id']}/pdf").status_code == 200

    # A report in Recently Deleted can still be restored, so its revision stays.
    assert api.delete(f"{base}/drafts/{report['id']}").status_code == 204
    edit(api, base, fourth, "Fifth")
    assert second in stored_revisions(template_id)


def test_startup_removes_copies_left_by_earlier_versions(api):
    base = create_shared(api)
    template_id = base.split("/")[-1]
    with Session(data.engine()) as db:
        template = db.get(data.Template, template_id)
        latest = template_versions.latest_revision(db, template).id
        db.add(data.TemplateRevision(id="old-copy", template_id=template_id, number=0, definition=template.definition,
                                     source_pdf=b"%PDF", blank_pdf=b"%PDF", thumbnail=b"png"))
        db.flush()
        db.add(data.TemplateSource(revision_id="old-copy", filename="old.pdf", format="pdf", payload=b"%PDF"))
        db.commit()
        template_versions.bootstrap(db)
        assert db.get(data.TemplateSource, "old-copy") is None
    assert stored_revisions(template_id) == {latest}
