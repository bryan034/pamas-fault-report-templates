# PAMAS

PAMAS is a Windows desktop app for turning PDF and Word forms into reusable
templates and filling reports from them with text, calculations, photos and
annotations. It runs offline: no account, internet connection or Docker is needed
on the computer that uses it.

## Windows desktop app

The installer is per user and needs no administrator rights. It runs the interface
in Electron with a private local backend, stores everything in one SQLite database
and converts Word uploads with bundled LibreOffice. OCR runs locally without an
external AI API.

[Windows desktop app](docs/windows-desktop.md) covers building and installing the
`.exe`, which templates ship with it, updates, and the unsigned-installer warning.

### Data and backup

Data stays on the computer in `%APPDATA%\Report Formatter\data\templates.sqlite`.
Updating or uninstalling the app leaves it in place. Use **Back up** to write a
`.rfbackup` file to a USB drive or synced folder, and **Restore** to bring it back.
Backups are not encrypted.

## Template and report workflow

1. Upload PDF or DOCX (20 MB / 20 rendered pages). Export spreadsheets to PDF
   before uploading. Review the pagination of converted Word files.
2. Review suggested fields. Add/move/resize text, number, date, calculated or
   image fields and covers. Scanned pages can use OCR. Fields and OCR
   suggestions require human review.
3. Configure explicit defaults, formulas, photo crop regions and extraction
   links. Sample readings and trial-report values are not saved as defaults.
4. Try the report flow, then save the template. Template edits create immutable
   revisions; existing drafts keep their original definition and background.
   A new revision replaces the previous copy unless a saved or recently deleted
   report still uses it.
5. Fill reports using sidebar/inline controls, add photos and annotations, and
   save a titled draft. Download PDF or Word from the editor or saved draft card.
   Font sizes use fixed dropdown choices; report text that does not fit its box
   shrinks to fit without changing the box or the selected size. Clean-template
   previews remain editable: select, move, resize and format fields/covers
   directly there.
6. For thermal photos, name nearby fields BX1, BX2 and BX3, upload an image and
   choose **Extract BX values from image**. OCR reads the whole photo and fills
   its closest matching fields on the same page. Review temperatures;
   unclear/conflicting readings keep existing values. Manual crops remain available.
7. Archive/recover templates. Deleted drafts can be restored for 30 days.
   Permanently deleting an archived template removes all its records immediately.

Preview and export share backend drawing code. Image boxes centre-crop without
stretching. Calculation errors identify source fields. Undo/redo is kept in memory:
100 changes in a report, five in the template builder. Word output uses editable
positioned text boxes over page artwork; PDF is the reference layout. See
[Word support](docs/word-templates.md), [field detection](docs/field-detection.md),
and [retention](docs/draft-retention.md).

## Development

Docker Compose runs the same interface and backend as a loopback-only web app with
PostgreSQL. It is the development and template-authoring environment.

Requires Docker Desktop. Copy `.env.example` to `.env` if it does not exist.
Set a long URL-safe database password and an `ONLYOFFICE_JWT_SECRET` of at least
32 random characters. Preserve the configured password when upgrading.

```sh
docker compose up --build -d
docker compose ps
```

Open http://localhost:5173. Frontend/Python source changes reload automatically.
Rebuild after dependency or Dockerfile changes. Recreate containers after
environment changes. Never use `docker compose down -v` to upgrade: it deletes
database volumes.

| Container | Purpose |
| --- | --- |
| web | React/Vinext template library, builder and report editor |
| word-gateway | Same-origin local UI/API routing on localhost:5173 |
| template-service | FastAPI document processing and persistence |
| onlyoffice | Private DOCX-to-PDF conversion |
| template-db | PostgreSQL; persistent `template-postgres` volume |

The backend and database expose only loopback ports 8001 and 5434 for local
administration.

### Ship templates in the installer

Author templates in the Compose app, then export them and build:

```sh
npm ci
cd desktop
npm ci
npm run seed
npm run build:windows
```

`npm run seed` copies the active templates from the Compose database volume into
the build. The installer contains those templates, so never commit or publish it.

### Back up development data

```sh
docker compose exec -T template-db pg_dump -U templates -d templates -Fc > templates-backup.dump
```

Keep backups separately protected and test restoration into a separate database.
Trash is not backup; application deletion does not erase retained backups.

## Architecture and source

- `app/`, `components/`, `lib/`: React/TypeScript UI, PDF.js, Tesseract.js.
- `desktop/`: Electron shell, static UI build and Windows packaging.
- `backend/app/template_main.py`: FastAPI template/report endpoints.
- `backend/app/template_pdf.py`, `template_word.py`: rendering and downloads.
- `backend/app/template_database.py`: SQLAlchemy models and storage.
- `backend/migrations/`: versioned Alembic schema; [migration guide](docs/database-migrations.md).
- `tests/`, `backend/tests/`: browser, helper and API checks; [verification](qa/README.md).

The database stores original uploads, canonical/clean PDFs, thumbnails, revisions,
draft values and photos. It is the persistent source of truth; preview-image caches
are temporary.
