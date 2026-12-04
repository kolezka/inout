# UI redesign drafts (Nord)

Static HTML mockups of the web app redesign, made in Design Studio from captures of the real Svelte UI. They are design references, not shipped code: nothing in `apps/` changes in this PR.

Open any file in a browser. Add `?theme=dark` for the dark theme. Layouts are responsive, so a narrow window shows the phone layout. Every version is kept; `meta.json` in each folder records the parent version, the direction and the backend work the screen needs.

All names, amounts, NIP numbers and files in the drafts are sample data.

## Screens

| Screen | Latest | Versions |
|---|---|---|
| Pulpit | [`screens/home/v3.html`](screens/home/v3.html) | v1, v2, v3 |
| Wpisy | [`screens/entries/v2.html`](screens/entries/v2.html) | v1, v2 |
| Faktury | [`screens/invoices/v3.html`](screens/invoices/v3.html) | v1, v2, v3 |
| Faktura (szczegóły) | [`screens/invoice-detail/v1.html`](screens/invoice-detail/v1.html) | v1 |
| Faktura otrzymana: sprawdzanie | [`screens/invoice-import/v1.html`](screens/invoice-import/v1.html) | v1 |
| Analiza | [`screens/insights/v5.html`](screens/insights/v5.html) | v1, v2, v3, v4, v5 |
| Asystent AI (pełny widok) | [`screens/assistant/v1.html`](screens/assistant/v1.html) | v1 |
| Kategorie | [`screens/categories/v1.html`](screens/categories/v1.html) | v1 |
| Ustawienia | [`screens/settings/v2.html`](screens/settings/v2.html) | v1, v2 |
| Logowanie | [`screens/login/v1.html`](screens/login/v1.html) | v1 |

## What changed against today's UI

- **Nord palette** on every screen, light and dark. Token values: [`palettes.py`](palettes.py), key `nord`.
- **Date range picker in the top bar** (Pulpit, Wpisy, Faktury, Analiza), one shared range with presets, a two-month calendar and Od/Do fields. Replaces the month stepper.
- **Invoices list:** search, status chips, filters, active filter tags, pagination. Tabs for issued and received invoices.
- **Received invoices:** upload a PDF or photo, fields are read automatically, the user reviews (uncertain fields highlighted) and accepts. The file stays attached.
- **AI assistant:** chat on Analiza and a compact card on Pulpit, both with "Rozszerz" into a full-screen view that keeps the current conversation (shared view transition). Replaces the one-shot AI explanation.
- **Categories:** segmented tab switcher with counts.
- **Settings:** split into Firma (seller, invoice templates) and Aplikacja (entries, devices, account).
- **Invoice detail:** the leftover "‹ Faktury" back link is gone.

## Frontend only vs backend work

Frontend only: Nord theme, invoices list look (search and filters can run in the browser, the list API already returns every invoice), Categories tabs, Settings layout, invoice detail link.

Needs backend work (from `meta.json` `proposed`):

- **Pulpit:** Pulpit chat card: shares the conversation with Analiza and the full view; one conversation store, not per screen.
- **Wpisy:** Date range on Wpisy: the entries list loads one month; it needs from/to.
- **Faktury:** Header date range on Faktury filters by issue date; the list API returns all invoices, so this can be done client-side now.
- **Faktury:** Received invoices with upload and automatic field extraction: needs a cost-invoice model (supplier, number, dates, net/VAT/gross, lines, bank account), file storage for attachments, an extraction step (PDF text layer first, OCR/vision model for images and scans) that returns values with per-field confidence, and a review state; nothing is saved as a cost until the user accepts.
- **Faktura otrzymana: sprawdzanie:** Extraction review: per-field confidence from the extractor (low confidence shown yellow with the reason), field-to-document highlight, supplier matching by NIP/VAT ID with category suggestion from history, sum check of lines vs total, queue of documents to review.
- **Analiza:** AI chat on Analiza: today the app only has a one-shot AI explanation (off in the capture). A chat needs a backend endpoint that keeps conversation turns and sends only category codes and amounts, the same privacy limit as the explanation; answers must quote app-computed numbers, not compute their own.
- **Analiza:** Arbitrary date ranges on Analiza: the insights API compares a month with the previous month; it needs from/to and a previous period of equal length, shared with Pulpit.
- **Asystent AI (pełny widok):** Full-screen AI chat route (e.g. /asystent/:conversationId) opened from Pulpit or Analiza with the current conversation; expand/collapse is a same-document View Transition (panel and full view share view-transition-name ai-chat, 320 ms, disabled with prefers-reduced-motion); Zwiń returns to the screen it came from.
- **Asystent AI (pełny widok):** Conversation history: list of past conversations with their date-range context, stored server-side with retention (30 days in the draft), same privacy limit (category codes and amounts only).
