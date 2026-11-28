# iOS Shortcut: Apple Wallet → InOut

Records a card payment from an Apple Wallet transaction automation. Retries never create duplicates; two separate purchases with the same amount stay two entries.

## 1. Create a device token

In InOut: **Ustawienia → Skróty iOS → Dodaj urządzenie**. Copy the `dev_…` token. It is shown once. To replace it later use **Nowy token**; the old token stops working immediately and queued retries from the same device still deduplicate.

## 2. Build the shortcut

Shortcuts app → **Automation → + → Transaction** (Wallet). Choose the cards, "Is Sent" off, "Run Immediately". Action list:

1. **Text** → `UUID` (use *Get Text from Input* of a **Generate UUID**-style action; on iOS 17+ use **Text** with the *UUID* variable from a **Random** action, or a stored random 32-hex string). Store as variable `EventId`.
   - The id must be created **once per Wallet transaction**, before any network call, and reused on every retry of that same transaction.
2. **Get Numbers from Input** on *Shortcut Input → Amount*. Multiply by 100 and **Round** to the nearest whole number → variable `AmountMinor` (grosze).
3. **Format Date** *Shortcut Input → Date* as ISO 8601 including time and offset → variable `When`.
4. **Get Contents of URL**
   - URL: `https://<your-host>/api/v1/shortcuts/transactions`
   - Method: `POST`
   - Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`
   - Request body (JSON):
     - `eventId`: `EventId`
     - `direction`: `expense`
     - `amountMinor`: `AmountMinor` (Number)
     - `currency`: `PLN`
     - `occurredAt`: `When`
     - `merchant`: *Shortcut Input → Merchant*
     - `cardAlias`: *Shortcut Input → Card or Pass* (name only)
5. **If** the result has no `id` → **Wait 10 s** → repeat step 4 with the **same** `EventId` (up to 3 times). Optionally **Show Notification** on final failure.

## 3. Server answers

| Status | Meaning |
|---|---|
| 201 | Recorded. |
| 200 with `replayed: true` | The same `eventId` was already recorded. Nothing new was added. |
| 409 `idempotency_conflict` | The same `eventId` came with a different amount or date. Nothing changed; check the shortcut. |
| 401 | Token missing, wrong or revoked. |
| 400 | Invalid amount, currency (only PLN) or date without an offset. |

## 4. Acceptance on a real iPhone (owner)

HTTP tests in `tests/shortcuts` prove the server behaviour. They do not prove the phone. Record these on the phone:

1. Pay with Wallet once → one entry appears in **Miesiąc** with source "Skrót iOS".
2. Turn on airplane mode, pay, turn it off, let the shortcut retry → still one entry.
3. Two separate payments of the same amount → two entries.
4. **Nowy token** in InOut, update the shortcut, pay → recorded; the old token gets 401.
