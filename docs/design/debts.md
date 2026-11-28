Status: approved by the owner on 2026-11-28 (as written). Implementation not started.

## Goal

The owner records debts (total balance and monthly instalment) and gets repayment plans. The app computes every amount. The AI only explains plans the app already computed. It never sees lender names or notes, and it cannot change records.

## Rules this feature must keep

1. A loan payout is not income. Adding a debt writes nothing to the ledger.
2. An instalment is an ordinary expense that is counted once. Linking that expense to a debt lowers the debt balance. It does not add a second expense.
3. All money is integer grosze. Interest uses the same half-away-from-zero rounding as invoices.
4. The AI request holds aliases ("dług 1"), kinds, rates and numbers only. The response may refer only to plan ids and debt aliases that exist in the request. Anything else is dropped, as `sanitizeResponse` already does for insights.
5. The feature works fully with AI switched off.

## Data model (migration 004_debts.sql)

`debts`
- `id`, `alias_no` (stable 1..n, used for the AI alias)
- `name` (owner's label, never sent to AI), `lender` (optional, never sent to AI), `notes`
- `kind`: `loan` | `mortgage` | `credit_card` | `installment` (0% split payment) | `private` | `other`
- `scope`: `personal` | `business`
- `annual_rate_bp` int, 0..10000 (basis points, 7.25% = 725)
- `min_payment_minor` bigint > 0, `due_day` 1..28
- `status`: `active` | `paid_off` | `archived`, `version`, timestamps

`debt_balances`: the balance the owner reads from the bank on a given date.
- `debt_id`, `as_of` date, `balance_minor` bigint >= 0, unique (`debt_id`, `as_of`)
- The first row is the opening balance from the add form.

`debt_payments`: links a ledger expense to a debt, the same way `invoice_payments` links income to an invoice.
- `debt_id`, `transaction_id` unique (one expense pays one debt), `amount_minor` (<= transaction amount)
- The linked transaction must be a non-voided expense. Voiding a linked transaction is refused (409), as for invoices.

Current balance = latest `debt_balances` row minus payments dated after it. The UI labels this "szacunek" (estimate), because the bank splits each payment into interest and principal and the app does not know that split. A fresh balance entry resets the estimate. The UI shows the date of the last balance entry. After 45 days it suggests updating it.

New expense category `debt_payment` ("Spłata długu"). The instalment form defaults to it. Any expense can still be linked.

## Plan computation (packages/domain/src/debts.ts)

Pure function, no DB:

```
planRepayment(debts: DebtState[], budgetMinor: number, strategy, startMonth) → Plan
```

- Simulate month by month, at most 600 months.
- Monthly interest = round(balance × annual_rate_bp / 120000). 0% debts accrue nothing.
- Each debt first gets its minimum (or what is left of the balance). The rest of the budget goes to the target debt chosen by the strategy. When a debt is paid off, its minimum rolls into the next target.
- If a minimum does not cover monthly interest, the debt is flagged `never_amortizes`. The plan reports it instead of looping.

Strategies, each producing a plan:
- `minimum`: minimums only (baseline).
- `avalanche`: extra money goes to the highest rate first (cheapest overall).
- `snowball`: extra money goes to the smallest balance first (fastest single wins).
- `minimum_save`: minimums only, the extra is shown as savings over the same horizon (for "spłacać czy odkładać").

Budget = sum of minimums + extra. The suggested extra is computed by the app from the last 3 full months:

```
freeCash = avg(income − expenses excluding debt_payment-linked amounts) − sum(minimums)
suggestedExtra = max(0, floor(freeCash × 0.5))
```

The 50% share is a default the owner can change. The owner can also type the extra directly. Months with no ledger data are skipped. With fewer than 3 months the UI says so.

Plan output: debt-free month, months to payoff, total interest, total paid, per-debt payoff month, interest saved vs `minimum`, the first 12 months of the schedule, and flags.

## AI explanation (opt-in, later)

Endpoint `POST /api/v1/debts/explain`, which reuses the insights plumbing: provider, monthly limit, timeout and the `ai_requests` log (hash only).

Request sent to the provider:

```
{ question, currency: "PLN", freeCashMinor, extraMinor,
  debts: [{ alias: "dług 1", kind, annualRateBp, balanceMinor, minPaymentMinor, neverAmortizes }],
  plans: [{ id: "avalanche", debtFreeMonth, months, totalInterestMinor, interestSavedMinor,
            payoffOrder: ["dług 2", "dług 1"] }] }
```

- `question` is one of a fixed set: `compare_plans`, `which_first`, `extra_vs_save`, `risks`. There is also an optional free text of up to 300 characters. Before it is sent, the server replaces any stored debt name or lender found in that text with its alias, and the UI warns that the text goes to the AI provider.
- Response: `{ summary, recommendedPlanId?, observations: [{ ref, text }] }`. Here `ref` is a plan id or a debt alias. Unknown refs are dropped. The plan cards and numbers on screen always come from the app. The AI text appears beside them under the label "Wyjaśnienie AI, liczby w tabeli są wiążące".
- "What if" works without AI: the owner changes the extra or the strategy, and the app recomputes instantly. The AI is asked again only on request.

## UI

New tab "Długi" (5 tabs, inside the HIG limit), in the inset-grouped style:
- Summary group: total balance (estimate), sum of monthly minimums, debt-free month for the chosen plan.
- Debts list: tile by kind, name, balance, rate, instalment, chevron to the detail view.
- Detail: balance history, linked payments, "Zapisz saldo z banku" (enter the balance from the bank), "Dodaj ratę" (new expense, or link an existing one).
- Plans: segmented control Lawina / Kula śnieżna / Minimum, extra-amount field with the suggested value, comparison rows (months, interest, saved), 12-month schedule.
- AI section: disabled state until a provider is configured.
- Month view: a "Raty długów" row in Podsumowanie (instalments paid this month). This is read only, not a second expense.

## Acceptance tests (tests/debts)

- Adding a 10 000,00 debt leaves cash flow unchanged.
- Expense 500,00 linked to a debt: month expenses +500,00 once, balance estimate −500,00. Linking the same transaction twice → 409. Voiding it → 409.
- Linking an income or a voided transaction → 400/409.
- Interest: 10 000,00 at 12% gives 100,00 in month 1. A 0% debt never accrues interest.
- Avalanche pays less total interest than snowball on a fixture where they differ. Snowball clears the smallest balance first.
- A minimum below the interest gives `never_amortizes`, with no infinite loop and a 600-month cap.
- Free cash is the average of 3 months excluding linked instalments, with fewer than 3 months reported.
- The captured AI request has no debt names, lenders, notes or the free-text debt names. Unknown refs are dropped from the response.
- e2e at 390px: add debt, link instalment, plans show, no overflow.

## Out of scope

Bank import, automatic interest and principal split, variable rates and rate schedules, currency other than PLN, reminders.
