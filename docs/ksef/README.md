# KSeF 2.0 integration adapter

Code lives in `integrations/ksef/`. The delivery client uses Bun and `node:crypto`. Offline verification of uploaded UPO files uses `xml-crypto` and `@xmldom/xmldom`.
The worker additionally parses X.509 KeyUsage with `@peculiar/asn1-x509` and `@peculiar/asn1-schema`.
Checked against the live TEST API on 2026-11-28 (API 2.10.1, build `2.10.1-te-20261126.1`).

## Online authentication (checked 2026-12-31, offline tests only)

- MF [certificate types and key profile](https://github.com/CIRFMF/ksef-api/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/certyfikaty-KSeF.md#L15-L20): type 1 is `Authentication` (Digital Signature); type 2 is `Offline` (Non-Repudiation) for QR II. The latter cannot authenticate. [Enrollment](https://github.com/CIRFMF/ksef-api/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/certyfikaty-KSeF.md#L102-L115) supports EC NIST P-256 (recommended) or RSA 2048.
- With a certificate the worker signs the [AuthTokenRequest](https://github.com/CIRFMF/ksef-api/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/uwierzytelnianie.md#L125-L135), **not the invoice**. [XAdES SignedInfo](https://github.com/CIRFMF/ksef-api/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/auth/podpis-xades.md#L40-L71): RSA PKCS#1 v1.5 SHA-256 or ECDSA SHA-256 with 64-byte `R || S` on P-256, not DER. This does not change session encryption.
- With a [KSeF token](https://github.com/CIRFMF/ksef-docs/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/uwierzytelnianie.md#L251-L303), the worker encrypts the portal token and challenge timestamp for MF. Both methods poll authentication status and redeem a short-lived access token. Only that access token authorizes invoice operations. The portal token is not an InOut API token or a bearer token.
- In **Ustawienia / Sprzedawca i faktury**, save, check the displayed saved fields and environment, tick the review box, then confirm. Confirmation requires an owner session and same-origin request. A stale revision or environment returns 409. Every save clears all reviews. Only the PROD stamp (`confirmed_at`) authorizes production; confirmation does not configure credentials, enable production or create a submission.
- The API and worker both require `KSEF_ENV=prod` plus `KSEF_ALLOW_PRODUCTION=true` for production. Use separate deployments, databases and secret bundles per environment. The seller profile itself is shared within a database. Jobs, including recovery, must match the worker environment and context NIP. Before a new production send, the current confirmed seller must match the frozen seller identity, address, email, tax status and account at the durable send claim, after authentication. Presentation-only changes (e.g. logo) require another confirmation but not another invoice. A profile change after the claim cannot recall an in-flight send. A queued job waits if confirmation is missing; a matching re-confirmation can resume an already queued job. An in-flight job still reconciles instead of being sent again. Restoring a deleted invoice always restores the local record; if delivery is not allowed, the existing cancelled submission needs an explicit resume after review.

### Worker secrets

Choose **one** source. Prefer a secret manager mounting files read-only at `KSEF_SECRETS_DIR`, readable only by the worker (container UID 10001). Never put material in a shared `.env`, build arguments, source, uploads, database, logs or chat. For platforms with worker-only runtime secret injection, use the equivalent independent secret variables.

Provide `environment` and `nip`, then choose **one** method:

- **Token:** provide `token` only. In the KSeF portal for the same environment and NIP, select **Tokeny / Generuj token** and **wystawianie faktur** (`InvoiceWrite`) for sending invoices and reading the worker's own status and UPO. Keep the token as one literal line, without a `Bearer` prefix. MF checks its permissions, validity dates and revocation when authenticating. Rotate it before expiry.
- **Certificate:** provide the `seal-*` files, optionally `subject-identifier-type`. Leave the token unset. Supplying both methods is an error, not a fallback.

| File | Worker-only variable | Contents |
| --- | --- | --- |
| `environment` | `KSEF_CREDENTIALS_ENV` | Origin of the bundle: `test`, `demo` or `prod`. Set independently of the deployment target. |
| `nip` | `KSEF_NIP` | 10-digit seller context NIP, not necessarily the identity on the certificate |
| `token` | `KSEF_TOKEN` | KSeF portal token instead of a certificate and key |
| `subject-identifier-type` | `KSEF_SUBJECT_IDENTIFIER_TYPE` | Optional [MF identity mode](https://github.com/CIRFMF/ksef-api/blob/ac7de0f7e8322fb832c75b37db33003a0e7843d2/uwierzytelnianie.md#L65-L87): `certificateSubject` by default; `certificateFingerprint` only when authorized by fingerprint. No automatic fallback. |
| `seal-cert.pem` | `KSEF_SEAL_CERT_PEM` | PEM leaf certificate, type 1 |
| `seal-key.pem` | `KSEF_SEAL_KEY_PEM` | Matching encrypted PKCS#8 PEM (`ENCRYPTED PRIVATE KEY`) |
| `seal-key.passphrase` | `KSEF_SEAL_KEY_PASSPHRASE` | Separate secret; one final LF/CRLF is removed from the file only |

A label is an operator assertion, not proof of issuance. Do not relabel or reuse credentials from another environment. Certificate chain verification is forced on DEMO and PROD. Only the legacy self-issued TEST fixture may omit the label and use a clear key. No source configured disables KSeF. Incomplete or mixed settings, mismatched labels and invalid local certificates cause a sanitized startup error. The worker exits 2 unless it can continue a configured bank sync independently. A syntactically valid token is not checked with MF at startup. Authentication failure before opening a session leaves the invoice unsent and eligible for retry.

On login failure, check the worker's `ksef_auth_wait` warning and the job's last error. The worker pauses login attempts for five minutes or the numeric `Retry-After`, whichever is longer. This pause is shared by jobs in that process. Each affected job retains its scheduled retry across restarts without spending its delivery, reconciliation or UPO retry budget. A fresh login refreshes MF keys. This does not retry rejected invoices or release jobs already held for review.

To switch or switch back, stop the worker with approval, replace the whole bundle (remove files for the previous method), keep the same environment and seller NIP, then restart. Review the queue first: pending work can resume immediately. Leave submitted jobs in place for reconciliation; never enqueue a second copy. Ensure the new identity can read outstanding sessions before revoking the old credential.

Stop old workers before changing versions: they do not scope claims by environment. Apply migration `028_seller_review.sql` before starting the API and worker. It clears legacy production stamps because they do not prove review of a saved revision. Review pending jobs before confirming the seller. Keep the migration on rollback; old saves still invalidate reviews. Do not start an old worker against mixed queues or type 1 bundles. Keep delivery disabled until compatible workers and independently approved credentials are ready.

The worker uses native keys (Bun documentation, `node:crypto` compatibility) and the [Node signing API](https://github.com/nodejs/node/blob/ce7aaf1cee78b8cf0ce17364260535c418d3ed26/doc/api/crypto.md#L4240) for `ieee-p1363`.

Offline verification: `KSEF_LIVE=0 bun test tests/ksef integrations/ksef tests/ops/bootstrap.test.ts` with OpenSSL and `xmlsec1` installed. Synthetic credentials and fake HTTP exercise both authentication methods, rejection and restart recovery; they do not establish acceptance by MF.

## Historical integration sources (checked 2026-11-28)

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

`createKsefClient({ environment: "prod" })` throws unless `allowProduction: true` is passed. A base URL other than the official endpoint of the selected environment also throws. Redirects are rejected. Only TEST was exercised; DEMO/PROD URLs come from the docs.

## Endpoints used

| Step | Method + path | Notes |
| --- | --- | --- |
| Challenge | `POST /auth/challenge` | returns `challenge`, `timestamp`, `timestampMs` |
| XAdES auth | `POST /auth/xades-signature` (`verifyCertificateChain=true` outside TEST) | body `application/xml`, signed `AuthTokenRequest` (ns `http://ksef.mf.gov.pl/auth/token/2.0`); 202 with `referenceNumber` + `authenticationToken` |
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

## Historical RSA seal test (TEST)

`selfsigned.ts` builds an RSA-2048 self-signed certificate that mimics a qualified company seal: subject
`C=PL, O=<name>, organizationIdentifier(2.5.4.97)=VATPL-<NIP>, CN=<name>`, no givenName/surname.
For this fixture, `xades.ts` builds an enveloped XAdES-BES signature (rsa-sha256, exc-c14n, references to the document with the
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
3. If neither finds it, **stop**. A miss does not establish non-acceptance. Keep the session, exact XML and
   evidence. A 440 duplicate identifies an earlier acceptance, not a rejection. Do not retry delivery to find out.
   Use `retry_reconcile` only for another lookup, or the reviewed legacy path below if independently resolved.

## Recovering legacy corrections without sending

These actions require an owner session. They use local data and signed evidence, not a KSeF connection.
Keep the original files. Preview does not store them. If in doubt, cancel and reconcile outside InOut.

* **Earlier correction with a signed UPO, later send inconclusive.** Open the earlier correction and verify its UPO.
  The preview can identify one later pre-032 held submission with matching FX and next amounts, an intact XML digest,
  a session, no invoice reference and a final unsuccessful lookup. A live job, contradictory status history
  (including 440), another competitor or a wrong base still blocks recovery. Compare the number and session.
  Only if you have **independent, documented confirmation** that KSeF did not accept the later correction,
  tick the declaration and give its reference (8 to 300 characters, no XML or secrets). InOut records your
  attestation; it does not verify the external document. Confirmation repeats all checks, closes that job
  as `done` and saves the earlier UPO in one transaction. `closed_unaccepted` is not a KSeF rejection.
  Session, XML, hashes and attempts remain. It cannot be resent. It stays issued locally and affects the
  balance until hidden. Hide it before issuing a replacement. Never count both deltas.
* **Cancelled USD correction with only the exchange rate wrong.** In deleted invoices select **Sprawdź kurs**,
  compare both rates, and use **Sprawdź i popraw kurs** only if it was never sent, including manually. Resolve
  an unanswered `np I` explicitly without changing the prior declaration. The original must be accepted in the
  same environment. The correction must still fit both local and accepted amounts and have no worker attempts,
  conflicting successors or evidence of delivery. Even a prior worker claim stopped at preflight is not
  a proven pre-claim cancellation. Leave such cases blocked for individual review. The repair archives the previous HTML, XML, hashes, rate
  and review in `correction_fx_repairs`, rebuilds the document from frozen snapshots with the original rate,
  and restores the item locally. Delivery remains cancelled, including after a later hide/restore. Only a separate
  explicit send can resume it. A stale version, digest, rate or balance requires fresh review.
* **USD correction without saved XML.** For an issue last saved before migration 032, verification may
  additionally build the historical FA(3) without `KursWaluty` from the
  same snapshots and accepted reference. It must match the signed hash byte for byte and pass XSD; never
  strip tags from a supplied document. Check the historical-format warning before saving. An existing frozen
  payload always wins. No fallback for export or enqueue. If `legacyTaxReview` is true the owner must
  explicitly answer the `np I` question (`buyerAccountsForTax` on **both** verify and confirm). The old
  renderer always set `P_18` to 1 for `np I`. An incompatible decision stops recovery; do not change the
  answer to get a match. The review stays with the receipt, not the original invoice or printed document.

API clients echo `legacyUsd: true` only when shown, and for `laterCorrection` supply `laterReview` with its
`reviewToken`, `nonAcceptanceConfirmed: true` and `evidenceReference`. A different receipt, session, hash,
version or new lookup invalidates the review. `POST .../repair-fx` takes the reviewed `version`, `xmlSha256`,
`originalRate`, `notSent: true` and, only when missing, `buyerAccountsForTax`.

**Switch and rollback.** Stop old API writers and drain workers **before** migrations 031 and 032. Neither
migration rewrites old invoices or requeues work. Migration 032 bounds eligibility because older writers
could have remained active during 027 and 028. Do not mix versions. Keep migrations and history on rollback.
Keep the old API and workers offline for these records, including XML downloads: the old GET handler can
return a closed submission's XML. The database guard only protects writes. It refuses older automatic
resumption of repaired submissions and updates to closed submissions. An old restore can therefore fail rather
than send. Use the recovery-aware API again for those records. The explicit send marker is scoped to the
submission and [current transaction](https://www.postgresql.org/docs/18/functions-admin.html#FUNCTIONS-ADMIN-SET)
(`set_config` with `is_local` true); a [BEFORE trigger](https://www.postgresql.org/docs/18/sql-createtrigger.html)
checks the old and new delivery before the write. Run `bun test ./tests/e2e/recovery.ts` for offline UI checks.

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

The Taxpayer Application checks more than the XSD. Its invoice form checks `P_1` against today's date
in Poland. InOut always keeps the original issue date, even for later downloads. For USD invoices the
form expects a rate per line, so new XML includes the invoice's stored rate in `FaWiersz/KursWaluty`.
InOut refuses to generate USD XML without a stored rate. If a correction with no submission has a different
rate from the accepted original, restore it, review and save it again before exporting or sending it.
Do not use ordinary restore to fix a cancelled delivery with a mismatched rate. See the reviewed repair below. See the [MF application manual, pp. 38 and 109](https://ksef.podatki.gov.pl/media/qocjn3ai/podrecznik-uzytkownika-aplikacji-podatnika-ksef-20_06082026.pdf#page=38)
and [MF handbook II, pp. 18 and 45](https://ksef.podatki.gov.pl/media/rronoxyt/podrecznik-ksef-20-cz-ii-wystawianie-i-otrzymywanie-faktur-w-ksef-06082026.pdf#page=45).

The runtime image includes `xmllint` for offline validation before download. Install `libxml2-utils` on
Debian for local development. Without `xmllint` the download returns 503, not a structurally checked file.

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
  confirmation. A stopped automatic rejection (`rejected` + `done`), duplicate (`440` + `held`),
  or restored pre-send cancellation (`queued` + `cancelled_at` + `done`, neither remote reference)
  can be reconciled with a trusted UPO for the same frozen bytes. This preserves the attempt history,
  archives the old references in `manual_confirmed`, and closes the existing job in the same transaction.
  There is one accepted number per environment (migration 027 rolls back on pre-existing duplicates).
  No new `ksef_sent` event or job is created. Acceptance blocks edits and operator retries.
- A correction uses the original's accepted number from that environment, regardless of delivery method.
  Its starting amounts must match the latest accepted state. Pending competing corrections, even those restored but still paused, block the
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
  `P_18` uses the same [invoice decision](../design/foreign-invoices.md#vat-rates) as the printed
  annotation, across both sides of a correction. `P_18A` is separate.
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

## Round trip CLI

`bun integrations/ksef/test-roundtrip.ts [--lab /tmp/ksef-lab] [--foreign]` runs steps 1 to 7 on TEST with synthetic NIPs and
writes `<lab>/evidence.json` (no secrets). Private key and cert go to `<lab>/secret/`; the lab dir must be under `/tmp`.

## np I decisions and upgrades

1. Pause issuance, edits and delivery, stop old workers and drain any active claims. Apply
   `030_np_i_buyer_tax.sql` before starting the matching API, web app and workers. It only adds nullable
   columns for the invoice decision, separate frozen-XML review and job hold. No HTML, XML, hash, status or other historical data is rewritten. Do not backfill
   from the previous automatic annotation, buyer address, rate or existing `P_18`.
2. Review pending `np I` invoices, including `StanPrzed` on corrections. An old invoice still shows its
   stored document and downloads its existing XML unchanged. Without a recorded decision, building a
   new XML, enqueueing or explicitly resending is blocked. A queued job without a session waits before
   authentication. An existing session still reconciles by the saved hash; status and UPO checks continue.
3. For an editable, unsent invoice, verify the tax treatment and save the explicit decision. As with
   any permitted edit, this regenerates the document and, **only for an unclaimed queued submission**,
   its XML and hash in the same transaction. A pending worker may resume within five minutes. Review
   before saving. For a cancelled job, resume explicitly after review. If the record is frozen, do not
   unlock it or change the XML: review the original and the KSeF status with the accountant before
   deciding how to correct it. An old custom template with missing or fixed wording needs updating.
4. For frozen payloads, compare the printed document, the transaction and the exact downloaded XML.
   Verify the remote status first. **Never send again if accepted or uncertain.** Use `retry_reconcile`
   to investigate an uncertain outcome. If both documents agree with the verified decision and a send
   is appropriate, use `POST /api/v1/invoicing/invoices/{id}/ksef/operator` with `note`, the explicit
   boolean `buyerAccountsForTax` and `xmlSha256` (Base64 SHA-256 of the reviewed bytes):
   - `confirm_queued_tax` only for `queued` without a session or invoice reference, e.g. after a failed
     login. Active jobs can run immediately. A cancelled job still needs a separate resume.
   - `mark_rejected_resend` only for `rejected` or `needs_reconciliation` after confirming non-receipt.
   - A stale hash or conflicting `P_18` blocks release. This is a separate, logged operator decision,
     not an edit to the invoice or XML. If the documents disagree, keep delivery blocked and obtain
     accounting review. `ksef_buyer_tax_blocked` signals pending jobs requiring an answer.
5. Rollback: stop new writes and delivery first. Keep the column and frozen payloads. The old code
   ignores negative decisions and may emit `1`, so keep issuance, edits, XML generation and sends
   disabled until a compatible version is restored. Do not run mixed versions.
