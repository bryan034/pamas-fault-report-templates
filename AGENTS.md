# PAMAS (Report Formatter)

A Windows desktop app that creates reusable PDF/DOCX templates and fills
revision-pinned reports with values, photos, calculations and OCR links.
Preserve these current workflows when cleaning up code. Remove code only after
checking its imports, routes, tests and saved-data compatibility requirements.

- Product: the Electron app in `desktop/`, running the shared UI and backend with
  SQLite and bundled LibreOffice. There is no cloud hosting and no sign-in.
- Development and template authoring: loopback-only Docker Compose with PostgreSQL
  and ONLYOFFICE. `npm run seed` in `desktop/` copies its templates into the installer.
- UI: React/TypeScript via Vinext/Vite; PDF.js and local Tesseract OCR. New pages
  also need a route in `desktop/web/main.tsx`.
- API/storage: FastAPI and SQLAlchemy; schema changes use Alembic in
  `backend/migrations/`. Never reintroduce startup `create_all` or a second ORM.
- Desktop build output contains customer templates; this repository is public, so
  never commit it.
- Never test against saved application data or delete database volumes. Backend
  and browser tests use disposable databases; PostgreSQL QA uses isolated schemas.
- Existing document compatibility and recovery code protects saved data. Its age
  alone is not evidence that it is unused.

See README.md, docs/windows-desktop.md, docs/database-migrations.md and
qa/README.md for the current workflow and verification commands.
