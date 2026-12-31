# KSeF 2.0 integration adapter

Code lives in `integrations/ksef/`. The delivery client uses Bun and `node:crypto`. Offline verification of uploaded UPO files uses `xml-crypto` and `@xmldom/xmldom`.
Checked against the live TEST API on 2026-11-28 (API 2.10.1, build `2.10.1-te-20261126.1`).

## Sources (checked 2026-11-28)

- OpenAPI, TEST: https://api-test.ksef.mf.gov.pl/docs/v2/openapi.json (server `https://api-test.ksef.mf.gov.pl/v2`)
- Extended docs: https://github.com/CIRFMF/ksef-api (`uwierzytelnianie.md`, `sesja-interaktywna.md`, `auth/podpis-xades.md`, `api-changelog.md`)
- C# reference client (signature layout, FA(3) template): https://github.com/CIRFMF/ksef-client-csharp
  (`KSeF.Client/Api/Services/SignatureService.cs`, `KSeF.Client.Tests.Core/Templates/invoice-template-fa-3.xml`)
- Integrator page: https://ksef.podatki.gov.pl/ksef-na-okres-obligatoryjny/wsparcie-dla-integratorow/
- FA(3) structure: https://ksef.podatki.gov.pl/informacje-ogolne-ksef-20/struktura-logiczna-fa-3/
- Vendored schemas and their source URLs and sha256: `integrations/ksef/schema/manifest.json`

## Base URLs

| env  | URL                                   |
| ---- | ------------------------------------- |
| test | `https://api-test.ksef.mf.gov.pl/v2`  |
| demo | `https://api-demo.ksef.mf.gov.pl/v2`  |
| prod | `https://api.ksef.mf.gov.pl/v2`       |

`createKsefClient({ environment: "prod" })` throws unless `allowProduction: true` is passed. A production
hostname with a non-prod environment also throws. Only TEST was exercised; DEMO/PROD URLs come from the docs.

## Endpoints used

| Step | Method + path | Notes |
| --- | --- | --- |
| Challenge | `POST /auth/challenge` | returns `challenge`, `timestamp`, `timestampMs` |
| XAdES auth | `POST /auth/xades-signature?verifyCertificateChain=false` | body `application/xml`, signed `AuthTokenRequest` (ns `http://ksef.mf.gov.pl/auth/token/2.0`); 202 with `referenceNumber` + `authenticationToken` |
| KSeF-token auth | `POST /auth/ksef-token` | `encryptedToken` = RSA-OAEP-SHA256(`token|timestampMs`) with the `KsefTokenEncryption` key. Implemented, not exercised live |
| Auth status | `GET /auth/rev2/{ref}` | Bearer = authenticationToken. `GET /auth/{ref}` is deprecated, sunset 2027-06-15 |
| Redeem | `POST /auth/token/redeem` | one time only; access token ~15 min, refresh token 7 days |
| Refresh | `POST /auth/token/refresh` | Bearer = refresh token |
| MF keys | `GET /security/public-key-certificates` | pick by `usage`: `SymmetricKeyEncryption` (session key), `KsefTokenEncryption` |
| Open session | `POST /sessions/online` | `formCode {systemCode:"FA (3)", schemaVersion:"1-0E", value:"FA"}`, AES-256 key wrapped with RSA-OAEP-SHA256, 16-byte IV |
| Send | `POST /sessions/online/{sessionRef}/invoices` | AES-256-CBC/PKCS#7 ciphertext + SHA-256 (Base64) and sizes of plain and cipher |
| Invoice status | `GET /sessions/{sessionRef}/invoices/{invoiceRef}` | |
| Session invoices | `GET /sessions/{sessionRef}/invoices` | used for reconciliation by hash |
| Close | `POST /sessions/online/{sessionRef}/close` | starts the session UPO |
| Session status | `GET /sessions/{sessionRef}` | 200 + `upo.pages[]` once the session UPO exists |
| Invoice UPO | `GET /sessions/{sessionRef}/invoices/ksef/{ksefNumber}/upo` | XML, schema upo-v4-3 |
| Session UPO | `GET /sessions/{sessionRef}/upo/{upoRef}` | |
| Metadata | `POST /invoices/query/metadata` | `subjectType` + `dateRange {dateType, from, to}`; results include `invoiceHash` |

## Authentication (TEST)

`selfsigned.ts` builds an RSA-2048 self-signed certificate that mimics a qualified company seal: subject
`C=PL, O=<name>, organizationIdentifier(2.5.4.97)=VATPL-<NIP>, CN=<name>`, no givenName/surname.
`xades.ts` builds an enveloped XAdES-BES signature (rsa-sha256, exc-c14n, references to the document with the
enveloped transform and to `SignedProperties`, SigningCertificate = SHA-256 cert digest + IssuerSerial). The same
layout as the official C# client.

Proven live: TEST accepts this certificate with `verifyCertificateChain=false`; status 200, method reported as
`xades.qualified-seal`. Any valid-checksum NIP works; TEST creates the context on first use. Self-signed
certificates are TEST-only; DEMO and PROD need a qualified certificate/seal or a KSeF certificate.

No XML canonicalizer is used. The signer emits every signed fragment already in exc-c14n form, which holds only
for XML it builds itself. Verified with `xmlsec1 --verify` and accepted by KSeF.

## State machine

Auth status codes: 100 in progress, 200 success; 415/425/450/460/470/480/500/550 are failures.

Invoice status (`SessionInvoiceStatusResponse.status.code`):

- 100 accepted for processing, 150 processing: NOT acceptance. A `referenceNumber` from the send call only
  means KSeF took the request.
- 200 success: the invoice is legally issued. `ksefNumber` and `acquisitionDate` (KSeF number assignment) are set.
  `permanentStorageDate` is filled later, asynchronously.
- 405, 410, 415, 430, 435, 440 (duplicate), 450, 500, 550: terminal failure. 440 has
  `extensions.originalKsefNumber` and `originalSessionReferenceNumber`.

Acceptance is status 200 with a `ksefNumber`. The UPO is the official proof: `NumerKSeFDokumentu`,
`SkrotDokumentu` (SHA-256 of the invoice XML) and `DataNadaniaNumeruKSeF`.

Interactive session status: 100 open, 170 closed, 200 processed (UPO available), 415/440/445 failure.

## Error classification (`KsefError.kind`)

| kind | cause | send outcome |
| --- | --- | --- |
| `network` | no HTTP response | ambiguous |
| `timeout` | client deadline | ambiguous |
| `server` | 5xx | ambiguous |
| `rejected` | 4xx except 401/403/429 | definitely not accepted; `exceptionCodes` from `exception.exceptionDetailList` |
| `unauthorized` | 401/403 | definitely not accepted |
| `rate_limited` | 429 (`retryAfterSec`) | definitely not accepted |
| `protocol` | malformed 2xx response | treat as ambiguous |

`err.ambiguous` / `err.definiteRejection` are shortcuts. Note that a 2xx send followed by invoice status >= 400
is a definite rejection reported through status, not an exception.

## Reconciling an ambiguous send

Store `invoiceHashB64 = sha256Base64(xml bytes)` and the session reference before calling `sendInvoice`.
After an ambiguous failure:

1. `findSessionInvoiceByHash(token, sessionRef, hash)` (lists `GET /sessions/{ref}/invoices`). If found, keep
   polling `getInvoiceStatus` with its `referenceNumber`. Proven live: the hash in the list equals ours.
2. If the session is gone or not found, query `POST /invoices/query/metadata` with `subjectType: "Subject1"` and a
   date range around the send, then match `invoiceHash`. Proven live: found within seconds using
   `dateType: "PermanentStorage"` (use `Invoicing` for something not yet permanently stored).
3. If neither finds it, resend the identical bytes. Proven live: resending an already accepted invoice gives status
   440 "Duplikat faktury" with the original KSeF number in `extensions`, so a resend cannot create a second invoice.
   Resend the same XML bytes only; a rebuilt XML with a new `DataWytworzeniaFa` has a different hash.

## Manual upload and receipt confirmation

1. On an issued invoice, **Pobierz XML do KSeF** downloads FA(3). Upload the file unchanged in the **same**
   KSeF environment. Do not also use **Wyślij do KSeF**. A download is neither a request to send nor proof
   of acceptance. InOut does not observe activity on the KSeF website.
2. Once accepted, obtain the signed XML UPO **for one invoice** (not the invoice XML, a PDF, or a batch
   receipt). Select **Potwierdź ręczną wysyłkę** and **Sprawdź UPO**. Review the invoice, environment,
   number and time. Cancelling leaves the invoice unchanged. TEST and DEMO are not production acceptance.
3. **Potwierdź przyjęcie** records the original receipt and invoice XML, both hashes, session, KSeF number,
   receipt timestamps and an operator audit entry. The accepted record is read-only. Use a correction,
   not a second send or an edit. Hiding and restoring the invoice preserves its acceptance and UPO.

### Trust configuration

Manual confirmation works **offline**. No tax credentials, worker, remote reads or invoice transmission are
needed. The API needs `xmllint` (`libxml2-utils`, included in the image) and one independently trusted
**MF UPO signing leaf certificate** SHA-256 fingerprint, 64 hex digits, for the current `KSEF_ENV`:
`KSEF_UPO_SIGNER_SHA256_TEST`, `KSEF_UPO_SIGNER_SHA256_DEMO` or `KSEF_UPO_SIGNER_SHA256_PROD`.
No pin means 503 for new verification or acceptance, not a bypass. No test pin or certificate is trusted by default. Production still requires
`KSEF_ALLOW_PRODUCTION=true`. Do not use the seller's certificate or the MF session encryption key.

Obtain the signing certificate through a separately authenticated MF source or a known genuine UPO
retrieved directly from the correct MF service. Verify the seal identity, certificate chain and validity
independently **before** pinning. For a trusted PEM certificate, `openssl x509 -in mf-upo.pem -outform DER | openssl dgst -sha256`
prints its fingerprint. Do not establish trust from the file being imported. Change the pin and restart
the API after independently checking a rotated signer. Remove the pin if trust is withdrawn. Existing
receipts stay available. This is signature integrity and explicit leaf trust, not a legal validation
service: no online revocation checks, trusted timestamp validation, or automatic certificate discovery.

### Evidence and concurrency contract

- Owner session and same-origin writes only. `GET /api/v1/invoicing/invoices/{id}/ksef/xml` returns the
  stored XML for a submission, otherwise the deterministic FA(3) from the current issued snapshots.
  Drafts, imports, deleted invoices and unsupported sellers are not eligible.
- `POST .../ksef/manual/verify` takes `{version, environment, upoXml}` (UTF-8, max 128 KiB). It writes
  nothing. `POST .../ksef/manual/confirm` takes the same fields plus the reviewed `ksefNumber`.
  A replay of already committed, byte-identical evidence only reads the stored result, including after
  a signer rotation. No client verdict is trusted. New verifications and confirmations both verify the enveloped RSA-SHA256 signature and its document and
  SignedProperties references, including the signing certificate digest and validity at signing time.
  Only authenticated content is read. The supported profile is UPO v4-3, one `Dokument`, FA (3) 1-0E.
  The signed receiver must match the configured environment **and** the invoice environment. The
  published XSD lacks the signature slot and fixes the production receiver name. Only the validation
  copy of the signed payload uses that name after the signed TE/TR/production name was checked.
- Compare seller NIP, invoice number, issue date and standard Base64 SHA-256 of the **exact** FA(3) UTF-8
  bytes to the same signed document. The optional separator between the two six-digit hex groups of a
  v4-3 number is omitted in the API, uniqueness check and KOR. The signed UPO is never rewritten.
  No invoice XML canonicalization or whitespace normalization. A
  builder change, edit or external reformat that changes bytes prevents confirmation. If the upload was
  accepted but the evidence does not match, reconcile the original file and UPO outside InOut. Do not resend.
- Each write locks the invoice, then the original for a correction, before inspecting any submission.
  Confirm rechecks version and XML under these locks. A concurrent edit or enqueue either wins first or
  observes acceptance. An active automatic submission, even queued, or an ambiguous failure blocks
  confirmation. A stopped automatic rejection (`rejected` + `done`) or duplicate (`440` + `held`)
  can be reconciled with a trusted UPO for the same frozen bytes. This preserves the attempt history,
  archives the old references in `manual_confirmed`, and closes the existing job in the same transaction.
  There is one accepted number per environment (migration 027 rolls back on pre-existing duplicates).
  No new `ksef_sent` event or job is created. Acceptance blocks edits and operator retries.
- A correction uses the original's accepted number from that environment, regardless of delivery method.
  Its starting amounts must match the latest accepted state. Pending competing corrections block the
  next delta. Hide corrections newest first; restore accepted ones before issuing another correction.
  Restore of a cancelled queue entry is refused if its delta is now stale: it must not be sent or
  added to the balance. A legacy queued correction with an unsettled base is held before opening a
  session. Hide it to cancel the queue; resolve earlier corrections and only restore a compatible delta.
- Drain jobs before switching environments. A worker skips other environments without consuming attempts.
  Global health checks still report overdue work until the matching worker resumes. A success status
  for different XML or a number already assigned elsewhere goes to reconciliation, not acceptance.

References checked 2026-12-31: MF [invoice UPO and XAdES](https://github.com/CIRFMF/ksef-docs/blob/ac7de0f7/faktury/sesje/sesja-sprawdzenie-stanu-i-pobranie-upo.md#L158-L206),
[environment names](https://github.com/CIRFMF/ksef-docs/blob/ac7de0f7/api-changelog.md#L563-L574),
[UPO v4-3](https://github.com/CIRFMF/ksef-docs/blob/ac7de0f7/faktury/upo/schemy/upo-v4-3.xsd),
[xml-crypto 6.4.0 verified references](https://github.com/node-saml/xml-crypto#verifying-xml-documents),
[PostgreSQL 18 row locks](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS).
Run `KSEF_LIVE=0 bun test tests/ksef` and `bun run test:e2e` on a local throwaway database. The test
signer is generated in memory. Do not run `stack-smoke.ts` or `test-roundtrip.ts` as offline tests.

## Validation

`validate.ts` runs `xmllint --nonet --schema` against `schema/schemat_FA(3)_v1-0E.xsd` with
`schema/catalog.xml` mapping the crd.gov.pl imports to local copies. Without xmllint it falls back to
`structuralCheckFa3` (namespace, form code, element order of the emitted subset, tag balance, amount format). The
fallback is not XSD validation.

## Known limitations

- `buildFa3Xml` covers VAT invoices and their corrections (KOR: lines before with `StanPrzed`, lines after,
  per-rate differences, reference to the original's KSeF number). Buyers: Polish NIP, EU VAT number
  (`KodUE`+`NrVatUE`), foreign id (`KodKraju`+`NrID`) or `BrakID`. Currencies PLN and USD; a non-PLN invoice may
  only carry rates without VAT (`np I` / `np II`, P_13_8 / P_13_9), so no `KursWalutyZ` or P_14_xW is emitted.
  `P_18` (reverse charge) is 1 when the invoice has `np II` lines, and for `np I` while
  `REVERSE_CHARGE_FOR_NP_I` in `apps/api/src/modules/invoices/document.ts` is true (to confirm with the
  accountant). No advances, margin, split payment, or export of goods. See `docs/design/foreign-invoices.md`.
- A correction is sent only after the original is accepted by KSeF (`409 ksef_original_not_accepted`), because the
  KOR must carry the original's KSeF number. Verified on TEST 2026-11-28: TEST-KOR accepted with status 200 and UPO.
- The TEST UPO does not validate against the published `upo-v4-3.xsd`: `NazwaPodmiotuPrzyjmujacego` is
  "Ministerstwo Finansów - środowisko testowe (TE)" (XSD fixes "Ministerstwo Finansów") and the XSD has no slot
  for the enveloped `ds:Signature`. The automatic worker relies on its authenticated API response and
  compares the number and hash. Manual confirmation instead verifies the uploaded signature as above.
- `auth_v2-0.xsd` does not compile in libxml2 (regex with `\b`); use `auth_v2-1.xsd` for checks.
- Session AES key lives only in memory (`OnlineSession.sessionKey`); a crashed process cannot send more
  invoices to that session, but can still read status/UPO with a fresh access token.
- Batch sessions, KSeF certificate enrollment, permissions, and fetching invoices from KSeF are not implemented.
- The repo `bunfig.toml` preloads `./tests/setup.ts`, which did not exist when this was written, so
  `bun test integrations/ksef` fails until that file exists. Workaround: `bun --config=<file without preload> test integrations/ksef`.

## Round trip CLI

`bun integrations/ksef/test-roundtrip.ts [--lab /tmp/ksef-lab] [--foreign]` runs steps 1 to 7 on TEST with synthetic NIPs and
writes `<lab>/evidence.json` (no secrets). Private key and cert go to `<lab>/secret/`; the lab dir must be under `/tmp`.
