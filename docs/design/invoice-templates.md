# Invoice PDF and editable templates

Status: approved by the owner 2026-11-29 (full HTML/CSS templates, Chromium in the API image).

## Goal

The owner edits the HTML/CSS of the invoice document in the web UI and downloads invoices as PDF.

## Decisions

- **Template language: Mustache subset**, implemented in `packages/domain/src/template.ts`: `{{path}}` (HTML escaped), `{{{path}}}` (raw, only for fields the app renders itself, e.g. `{{{tables.lines}}}`), `{{#path}}...{{/path}}` (section: loop over a list or show if truthy), `{{^path}}...{{/path}}` (inverted). No helpers, no partials, no code. Why: logic-less, easy to validate, no dependency.
- **Required fields are checked on save**, from the rendered output of a fixed sample invoice: seller and buyer name and NIP, number, issue date, sale date, line names, the totals per rate and the amount due. A template that drops one of them is refused with the list of missing fields. Why: full HTML freedom makes it easy to delete something a VAT invoice must show.
- **Templates are versioned and immutable.** Saving creates a new version; one template is the default. An issued invoice stores the HTML it was issued with (`document_html`, unchanged) and the template version id. Editing a template never changes an issued document or its SHA-256.
- **The built-in template is version 1** and is the current `renderInvoiceHtml` output expressed as a template. It cannot be edited, only copied.
- **PDF from Chromium in the API image**, driven over CDP: `Emulation.setScriptExecutionDisabled`, request interception that fails every request except the document itself, inline CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:`. Images and fonts only as `data:` URIs. One browser process is started lazily and reused; each render gets its own target and is closed after. Timeout 10 s.
- **PDF of an issued invoice is rendered from the stored `document_html`**, so it always matches the hashed document. It is not stored; it is regenerated on request (deterministic input, cheap).
- **Draft preview** renders the selected template with the draft's data and the "PODGLĄD SZKICU" banner, which templates cannot remove (the app injects it outside the template).

## API

- `GET /invoicing/templates` list (id, name, isDefault, builtin, latest version, updatedAt).
- `GET /invoicing/templates/:id` latest version source.
- `POST /invoicing/templates` create (name, html, optional `fromTemplateId`).
- `PUT /invoicing/templates/:id` save a new version (html, name).
- `POST /invoicing/templates/:id/default` make default.
- `POST /invoicing/templates/preview` render posted html with sample data (HTML) for the live preview; returns missing required fields.
- `GET /invoicing/invoices/:id/pdf` PDF of the issued document, or of the draft preview.
- Draft invoices get an optional `templateId`; issuing uses it, else the default.

## Out of scope

Email sending, external images, per-buyer templates, KSeF visualisation rules (the KSeF FA(3) XML stays the legal document; the PDF is the human copy).
