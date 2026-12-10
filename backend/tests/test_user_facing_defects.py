"""Regressions for failures users saw as lost data, garbled output or opaque errors."""

import base64
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from io import BytesIO
from types import SimpleNamespace
from zipfile import ZipFile

import pdfplumber
import pypdfium2 as pdfium
import pytest
from fastapi import HTTPException
from lxml import etree
from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.generic import RectangleObject
from reportlab.pdfgen import canvas
from sqlalchemy import event
from sqlalchemy.orm import Session

from app import desktop, google_auth, onlyoffice, template_main
from app.template_database import Draft, DraftImage, Template, WordDocument, engine
from app.template_models import TemplateDefinition, TemplateReport, resolved_values
from app.template_pdf import analyze_pdf, clean_pdf, generate_field_layers, generate_pdf
from app.template_word import generate_docx
from app.word_conversion import ConverterUnavailable, validate_docx
from test_desktop import migrated_database, titles
from test_templates import definition, sample_pdf


def image_file(mode="RGB", color="red", kind="PNG", **options):
    output = BytesIO()
    Image.new(mode, (80, 60), color).save(output, kind, **options)
    return output.getvalue()


def create_template(api, schema=None):
    response = api.post(
        "/api/templates",
        data={"title": "Template", "definition_json": (schema or definition()).model_dump_json()},
        files={"pdf": ("a.pdf", sample_pdf(), "application/pdf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def save_draft(api, template, draft_id=None, values=None, photo=None, title="Report"):
    url = f"/api/templates/{template['id']}/drafts" + (f"/{draft_id}" if draft_id else "")
    return api.request(
        "PUT" if draft_id else "POST",
        url,
        data={
            "report_json": json.dumps({"title": title, "values": values or {}}),
            "image_fields": json.dumps(["photo"] if photo else []),
        },
        files=[("images", ("photo.jpg", photo, "image/jpeg"))] if photo else None,
    )


def one_field(**overrides):
    field = {"id": "a", "label": "Reading", "kind": "textarea", "page": 0, "font": "Helvetica",
             "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.3, "font_size": 12, "alignment": "left"}
    return TemplateDefinition.model_validate(
        {"pages": [{"width": 400, "height": 500}], "fields": [{**field, **overrides}]}
    )


def blank_page(width=400, height=500):
    output = BytesIO()
    pdf = canvas.Canvas(output, pagesize=(width, height))
    pdf.showPage()
    pdf.save()
    return output.getvalue()


def word_lines(payload):
    with ZipFile(BytesIO(payload)) as archive:
        root = etree.fromstring(archive.read("word/document.xml"))
    return [node.text for node in root.iter("{*}t")]


def native_word_draft(api):
    template = create_template(api)
    draft = save_draft(api, template).json()
    with Session(engine()) as db:
        row = db.get(Template, template["id"])
        row.definition = {**row.definition, "editor_kind": "native-docx"}
        db.add(WordDocument(id=draft["id"], template_id=row.id, draft_id=draft["id"], payload=b"docx"))
        db.commit()
    return f"/api/templates/{template['id']}/drafts/{draft['id']}/download"


@pytest.mark.parametrize("error,status", [(ConverterUnavailable("LibreOffice was not found"), 503),
                                          (ValueError("Word conversion timed out"), 422)])
def test_word_conversion_failure_is_not_reported_as_access_misconfiguration(api, monkeypatch, error, status):
    url = native_word_draft(api)

    def fail(_payload):
        raise error

    monkeypatch.setattr(template_main, "docx_to_pdf", fail)
    response = api.get(url)
    assert (response.status_code, response.json()["detail"]) == (status, str(error))


def test_unexpected_value_error_stays_a_server_error(api, monkeypatch):
    template = create_template(api)

    def fail(_template):
        raise ValueError("internal")

    monkeypatch.setattr(template_main, "summary", fail)
    response = api.get(f"/api/templates/{template['id']}")
    assert response.status_code == 500


@pytest.mark.parametrize("payload", [b"%PDF-1.7 truncated", b"%PDF-"])
def test_trial_report_with_corrupt_pdf_is_actionable(api, payload):
    response = api.post(
        "/api/template-try-report",
        data={"definition_json": definition().model_dump_json(), "report_json": "{}"},
        files={"pdf": ("a.pdf", payload, "application/pdf")},
    )
    assert response.status_code == 422, response.text
    assert "could not be read as a PDF" in response.json()["detail"]


def test_truncated_photo_is_rejected_when_uploaded(api):
    output = BytesIO()
    Image.effect_noise((400, 300), 60).convert("RGB").save(output, "JPEG")
    truncated = output.getvalue()[: len(output.getvalue()) // 2]
    response = save_draft(api, create_template(api), photo=truncated)
    assert response.status_code == 415, response.text
    assert "Photo" in response.json()["detail"]


def test_previously_saved_damaged_photo_names_the_box_on_download(api):
    template = create_template(api)
    draft = save_draft(api, template, photo=image_file(kind="JPEG")).json()
    with Session(engine()) as db:
        db.get(DraftImage, (draft["id"], "photo")).payload = b"damaged"
        db.commit()
    for kind in ("pdf", "docx"):
        response = api.get(f"/api/templates/{template['id']}/drafts/{draft['id']}/download?format={kind}")
        assert response.status_code == 422, response.text
        assert response.json()["detail"].startswith("Photo:")


def test_multi_picture_camera_jpeg_is_accepted(api):
    output = BytesIO()
    Image.new("RGB", (80, 60), "red").save(
        output, "MPO", save_all=True, append_images=[Image.new("RGB", (80, 60), "blue")]
    )
    response = save_draft(api, create_template(api), photo=output.getvalue())
    assert response.status_code == 200, response.text
    assert response.json()["images"][0]["media_type"] == "image/jpeg"


@pytest.mark.parametrize("mode,color", [("RGBA", (0, 0, 0, 0)), ("LA", (0, 0))])
def test_transparent_photo_areas_print_white_not_black(mode, color):
    schema = one_field(kind="image")
    payload = generate_pdf(blank_page(), schema, TemplateReport(), {"a": image_file(mode, color)})
    with pdfium.PdfDocument(payload) as document:
        pixel = document[0].render().to_pil().convert("RGB").getpixel((200, 125))
    assert min(pixel) > 250


def test_replacing_only_a_photo_updates_the_draft_timestamp(api):
    template = create_template(api)
    first = save_draft(api, template, photo=image_file(color="red")).json()
    second = save_draft(api, template, first["id"], photo=image_file(color="blue")).json()
    assert second["updated_at"] > first["updated_at"]


def test_timestamps_state_utc_on_sqlite_too(api):
    template = create_template(api)
    draft = save_draft(api, template).json()
    listed = api.get(f"/api/templates/{template['id']}/drafts").json()["drafts"][0]
    stamps = [template["created_at"], api.get("/api/templates").json()["templates"][0]["created_at"],
              draft["created_at"], draft["updated_at"], listed["created_at"], listed["updated_at"]]
    for stamp in stamps:
        assert datetime.fromisoformat(stamp).utcoffset() == timedelta(0), stamp


def test_save_overtaken_during_processing_is_a_conflict(api, monkeypatch):
    template = create_template(api)
    real = template_main.clean_pdf

    def overtaken(*args):
        response = api.post(
            f"/api/templates/{template['id']}/report-defaults",
            json={"expected_revision_id": template["revision_id"], "font_sizes": {"company": 20}},
        )
        assert response.status_code == 200, response.text
        return real(*args)

    monkeypatch.setattr(template_main, "clean_pdf", overtaken)
    response = api.put(
        f"/api/templates/{template['id']}",
        data={"title": "Mine", "definition_json": definition().model_dump_json(),
              "expected_revision_id": template["revision_id"]},
    )
    assert response.status_code == 409, response.text
    latest = api.get(f"/api/templates/{template['id']}").json()
    assert (latest["revision_number"], latest["title"]) == (2, "Template")


def test_word_restore_finished_twice_creates_one_revision(api, monkeypatch):
    template = create_template(api)
    with Session(engine()) as db:
        row = db.get(Template, template["id"])
        row.definition = {**row.definition, "editor_kind": "native-docx"}
        db.add(WordDocument(id=row.id, template_id=row.id, payload=b"docx"))
        db.commit()
    calls = []

    def convert(_payload):
        calls.append(True)
        if len(calls) == 1:
            assert api.post(f"/api/templates/{template['id']}/restore-overlay").status_code == 200
        return sample_pdf()

    monkeypatch.setattr(template_main, "docx_to_pdf", convert)
    response = api.post(f"/api/templates/{template['id']}/restore-overlay")
    assert response.status_code == 200, response.text
    assert response.json()["revision_number"] == 2


def test_invalid_template_message_is_readable(api):
    broken = definition().model_dump(mode="json")
    broken["fields"][0]["x"] = 0.9
    response = api.post(
        "/api/templates",
        data={"title": "T", "definition_json": json.dumps(broken)},
        files={"pdf": ("a.pdf", sample_pdf(), "application/pdf")},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == "fields.0: A box must stay inside its page or image"


@pytest.mark.parametrize("field,value,message", [
    ("temp", "12,5", "Temperature must be a finite number"),
    ("date", "31/12/2026", "Date must be a valid date"),
])
def test_invalid_values_name_the_field(api, field, value, message):
    response = save_draft(api, create_template(api), values={field: value})
    assert response.status_code == 422
    assert response.json()["detail"] == message


def test_null_characters_are_dropped_before_saving(api):
    response = save_draft(api, create_template(api), values={"company": "Ac\u0000me"}, title="Re\u0000port")
    assert response.status_code == 200, response.text
    assert response.json()["form"]["values"]["company"] == "Acme"
    assert response.json()["title"] == "Report"


@pytest.mark.parametrize("name,payload,message", [
    ("empty.pdf", b"", "The file is empty"),
    ("x" * 300 + ".docx", b"junk", "could not be read as a Word"),
    ("locked.docx", bytes.fromhex("d0cf11e0a1b11ae1") + b"0" * 100, "password"),
])
def test_unusable_uploads_say_why(api, name, payload, message):
    response = api.post("/api/templates/analyze", files={"pdf": (name, payload)})
    assert response.status_code in {415, 422}, response.text
    assert message in response.json()["detail"]


def test_download_keeps_non_ascii_title():
    header = template_main.document_response(b"x", "pdf", "Café 检查").headers["content-disposition"]
    assert 'filename="Cafe.pdf"' in header
    assert "filename*=UTF-8''Caf%C3%A9%20%E6%A3%80%E6%9F%A5.pdf" in header


def form_pdf(options=None, widgets=1):
    output = BytesIO()
    pdf = canvas.Canvas(output, pagesize=(600, 700))
    for index in range(widgets):
        if options:
            pdf.acroForm.choice(name=f"c{index}", x=100, y=600, width=200, height=20,
                                options=options, value=options[0])
        else:
            pdf.acroForm.textfield(name=f"t{index}", x=100, y=600, width=200, height=30, value="PREFILLED")
    pdf.showPage()
    pdf.save()
    return output.getvalue()


@pytest.mark.parametrize("options", [["x" * 200, "y"], [str(i) for i in range(150)], ["a", " "]])
def test_form_with_unusual_dropdown_still_uploads(options):
    field = analyze_pdf(form_pdf(options))["definition"]["fields"][0]
    assert field["kind"] == "select"
    assert 0 < len(field["options"]) <= 100
    assert all(option.strip() and len(option) <= 160 for option in field["options"])


def test_form_with_too_many_widgets_still_uploads():
    assert len(analyze_pdf(form_pdf(widgets=305))["definition"]["fields"]) == 300


def test_filled_form_values_remain_in_the_background_unless_cleared():
    schema = TemplateDefinition(pages=[{"width": 600, "height": 700}])
    blank, _ = clean_pdf(form_pdf(), schema)
    with pdfium.PdfDocument(blank) as document:
        region = document[0].render().to_pil().convert("L").crop((102, 72, 298, 98))
    assert region.getextrema()[0] < 100


@pytest.mark.parametrize("boxes", [
    {"cropbox": [100, 200, 500, 600]},
    {"mediabox": [100, 200, 500, 600]},
])
def test_field_suggestions_follow_the_visible_page_area(boxes):
    output = BytesIO()
    pdf = canvas.Canvas(output, pagesize=(600, 700))
    pdf.rect(150, 450, 200, 40)
    pdf.setFont("Helvetica", 8)
    pdf.drawString(155, 480, "Company")
    pdf.showPage()
    pdf.save()
    writer = PdfWriter(clone_from=BytesIO(output.getvalue()))
    for name, value in boxes.items():
        setattr(writer.pages[0], name, RectangleObject(value))
    cropped = BytesIO()
    writer.write(cropped)
    result = analyze_pdf(cropped.getvalue())["definition"]
    assert result["pages"] == [{"width": 400, "height": 400}]
    field = result["fields"][0]
    assert field["label"] == "Company"
    assert field["x"] * 400 == pytest.approx(53, abs=1)
    assert (field["y"] + field["height"]) * 400 == pytest.approx(147, abs=1)


@pytest.mark.parametrize("value,expected", [
    ("a\r\nb", ["a", "b"]),
    ("a\tb\x0bc\x01", ["a b", "c"]),
    ("25℃ 77℉", ["25°C 77°F"]),
])
def test_pasted_control_and_temperature_characters_print_cleanly(value, expected):
    layers = generate_field_layers(one_field(), TemplateReport(values={"a": value}), {})
    with pdfplumber.open(BytesIO(base64.b64decode(layers["pdf"]))) as pdf:
        assert [line["text"] for line in pdf.pages[0].extract_text_lines()] == expected


@pytest.mark.parametrize("value", ["L1     42.5", "   indented", "10 Ω ≥ 5", "检查完成"])
def test_word_download_keeps_the_typed_text(value):
    payload = generate_docx(blank_page(), one_field(), TemplateReport(values={"a": value}), {})
    assert word_lines(payload) == [value]


def test_word_download_accepts_a_pasted_control_character_in_the_title():
    payload = generate_docx(blank_page(), one_field(), TemplateReport(title="A\x0bB"), {})
    assert payload.startswith(b"PK")


def test_calculation_never_prints_negative_zero():
    schema = TemplateDefinition.model_validate({
        "pages": [{"width": 400, "height": 500}],
        "fields": [
            *[{**one_field(kind="number").fields[0].model_dump(), "id": key} for key in ("a", "b")],
            {**one_field().fields[0].model_dump(), "id": "d", "kind": "calculated",
             "calculation": {"operation": "difference", "fields": ["a", "b"]}},
        ],
    })
    report = TemplateReport(values={"a": "1", "b": "1.001"})
    assert resolved_values(schema, report)["d"] == "0"


def test_unreadable_converter_reply_reports_unavailable(api, monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_JWT_SECRET", "s" * 40)
    monkeypatch.setenv("ONLYOFFICE_INTERNAL_URL", "http://onlyoffice")
    monkeypatch.setenv("ONLYOFFICE_CALLBACK_BASE", "http://backend")
    monkeypatch.setattr(onlyoffice, "validate_docx", lambda _payload: None)
    real_client = onlyoffice.httpx.Client
    transport = onlyoffice.httpx.MockTransport(
        lambda _request: onlyoffice.httpx.Response(200, text="<html>starting</html>")
    )
    monkeypatch.setattr(onlyoffice.httpx, "Client", lambda **options: real_client(transport=transport, **options))
    with pytest.raises(ConverterUnavailable):
        onlyoffice.request_pdf(b"docx")


def test_listing_templates_and_drafts_does_not_query_per_row(api):
    template = create_template(api)
    save_draft(api, template)

    def count(url):
        statements = []

        def record(*args):
            statements.append(args[2])

        event.listen(engine(), "before_cursor_execute", record)
        try:
            assert api.get(url).status_code == 200
        finally:
            event.remove(engine(), "before_cursor_execute", record)
        return len(statements)

    urls = ["/api/templates", f"/api/templates/{template['id']}/drafts"]
    before = [count(url) for url in urls]
    for _ in range(3):
        create_template(api)
        save_draft(api, template)
    assert [count(url) for url in urls] == before


def test_session_expiry_respects_the_database_timezone(monkeypatch):
    expired = datetime.now(timezone(timedelta(hours=8))) - timedelta(minutes=1)
    row = SimpleNamespace(expires_at=expired, email="a@example.com")

    class Rows:
        def __init__(self, _engine):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def get(self, *_args):
            return row

    monkeypatch.setattr(google_auth, "Session", Rows)
    monkeypatch.setattr(google_auth, "engine", lambda: None)
    with pytest.raises(HTTPException) as raised:
        google_auth.session_identity(SimpleNamespace(cookies={google_auth.SESSION_COOKIE: "token"}))
    assert raised.value.status_code == 401


def test_backup_can_be_restored_over_a_damaged_database(monkeypatch, tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    database = data / desktop.DATABASE_NAME
    source = migrated_database(monkeypatch, tmp_path / "good.sqlite", "Restored")
    desktop.copy_database(tmp_path / "good.sqlite", data / desktop.PENDING_RESTORE_NAME)
    source.dispose()
    database.write_bytes(b"damaged" * 500)
    desktop.prepare_database(data, None)
    assert titles(database) == ["Restored"]
    kept = list((data / desktop.SAFETY_FOLDER).glob("*.damaged"))
    assert [path.read_bytes() for path in kept] == [b"damaged" * 500]


def test_misconfigured_access_mode_still_explains_itself(api, monkeypatch):
    monkeypatch.setenv("TEMPLATE_ACCESS_MODE", "bogus")
    for url in ("/api/auth/config", "/api/templates"):
        response = api.get(url)
        assert (response.status_code, response.json()["detail"]) == (503, "Application access is not configured")
