"""Caching and write-avoidance must not change what is stored, served or printed."""

from io import BytesIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import event

from app import desktop, preview_assets, template_database, template_pdf
from app.template_models import TemplateField
from test_audit import create_shared, image_bytes


def other_image():
    output = BytesIO()
    Image.new("RGB", (30, 20), "blue").save(output, "PNG")
    return output.getvalue()


def test_autosave_writes_only_changed_photos(api):
    base = create_shared(api)
    report = {"report_json": '{"title":"Autosave","values":{"company":"Acme"}}'}
    with_photo = {**report, "image_fields": '["photo"]'}

    def upload(payload, name="a.png"):
        return {"images": (name, payload, "image/png")}

    draft = api.post(base + "/drafts", data=with_photo, files=upload(image_bytes())).json()
    url = f"{base}/drafts/{draft['id']}"
    writes = []

    def record(connection, cursor, statement, *_):
        if "template_draft_images" in statement and not statement.startswith("SELECT"):
            writes.append(statement.split()[0])

    engine = template_database.engine()
    event.listen(engine, "before_cursor_execute", record)
    try:
        same = api.put(url, data=with_photo, files=upload(image_bytes()))
        assert same.status_code == 200 and writes == []
        assert same.json()["images"] == draft["images"]
        assert same.json()["updated_at"] > draft["updated_at"]

        renamed = api.put(url, data=with_photo, files=upload(image_bytes(), "b.png"))
        assert renamed.json()["images"][0]["filename"] == "b.png" and writes == ["UPDATE"]
        replaced = api.put(url, data=with_photo, files=upload(other_image(), "b.png"))
        assert replaced.status_code == 200 and writes == ["UPDATE", "UPDATE"]
        assert api.get(url + "/images/photo").content == other_image()

        assert api.put(url, data=report).json()["images"] == []
        assert writes == ["UPDATE", "UPDATE", "DELETE"]
        assert api.put(url, data=with_photo, files=upload(image_bytes())).status_code == 200
        assert writes == ["UPDATE", "UPDATE", "DELETE", "INSERT"]
        assert api.get(url + "/images/photo").content == image_bytes()
    finally:
        event.remove(engine, "before_cursor_execute", record)


def test_preview_assets_expire_after_inactivity_not_after_upload(monkeypatch):
    clock = [0]
    monkeypatch.setattr(preview_assets, "monotonic", lambda: clock[0])
    token = preview_assets.put("template", "revision", {})
    for clock[0] in (preview_assets.TTL, 2 * preview_assets.TTL):
        assert preview_assets.get(token, "template", "revision") == {}
    clock[0] += preview_assets.TTL + 1
    with pytest.raises(Exception, match="expired"):
        preview_assets.get(token, "template", "revision")
    preview_assets.discard_template("template")


def test_fitted_photos_are_reused_bounded_and_never_cache_failures(monkeypatch):
    template_pdf._fitted_photos.clear()
    field = TemplateField(id="photo", label="Photo", kind="image", page=0, x=0, y=0, width=1, height=1)
    decoded = []
    original = template_pdf._opaque_photo
    monkeypatch.setattr(template_pdf, "_opaque_photo", lambda *args: decoded.append(1) or original(*args))

    def paint(payload, width=100):
        pdf = template_pdf.canvas.Canvas(BytesIO())
        page = template_pdf.PageSize(width=width, height=100)
        box = template_pdf.PageBox(page=0, x=0, y=0, width=1, height=1)
        report = template_pdf.TemplateReport(title="Cache")
        template_pdf._paint_field(pdf, field, box, page, report, {}, {"photo": payload})

    paint(image_bytes())
    paint(bytes(bytearray(image_bytes())))
    assert len(decoded) == 1
    paint(image_bytes(), width=120)
    assert len(decoded) == 2
    for _ in range(2):
        with pytest.raises(ValueError, match="Photo: this photo is damaged"):
            paint(b"damaged")
    assert len(decoded) == 4
    for width in range(200, 200 + 2 * template_pdf.FITTED_PHOTOS_KEPT):
        paint(image_bytes(), width)
    assert len(template_pdf._fitted_photos) == template_pdf.FITTED_PHOTOS_KEPT


def test_only_hashed_build_assets_are_cached_forever(tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets/index-abc123.js").write_text("export {};")
    (tmp_path / "index.html").write_text("<title>shell</title>")
    (tmp_path / "pdf.worker.min.mjs").write_text("export {};")
    application = FastAPI()
    desktop.install_web_app(application, tmp_path)
    client = TestClient(application)
    assert "immutable" in client.get("/assets/index-abc123.js").headers["cache-control"]
    for path in ("/", "/templates/new", "/pdf.worker.min.mjs", "/assets/missing.js", "/assets/../index.html"):
        assert client.get(path).headers["cache-control"] == "no-cache", path
