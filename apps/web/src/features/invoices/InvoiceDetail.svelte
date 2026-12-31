<script lang="ts">
  import { tick } from "svelte";
  import { get, post, del, upload, money as pln, parseMoney, localNow, warsawToIso, currentMonth, errorText, ApiFailure, fxRateText, plDate } from "../../lib/api.ts";
  import { ask } from "../../lib/confirm.ts";
  import { invoiceFileName } from "../../../../../packages/domain/src/invoices.ts";
  import { displayTaxId } from "../../../../../packages/domain/src/parties.ts";
  import { warsawDay, daysBetween } from "../../lib/route.ts";
  import { confirmRestore, environment, envLabel, statusEnvironment, type Environment } from "./ksef-environment.ts";
  import InvoiceEditor from "./InvoiceEditor.svelte";
  import ManualKsef, { ORIGINAL_REQUIRED, environmentName, type Receipt } from "./ManualKsef.svelte";
  import { hasNpI } from "./editor-form.ts";
  let { id, correcting = false, go }: { id: string; correcting?: boolean; go: (hash: string) => void } = $props();

  let inv = $state<any>(null);
  // Drafts have no seller snapshot yet; the live profile stands in for bank details and the signatory.
  let liveSeller = $state<any>(null);
  let ksef = $state<any>(null);
  let activeEnv = $state<Environment | null>(null);
  let detailsReady = $state(false);
  let loadId = 0;
  let manual = $state(false);
  let acceptedNotice = $state<HTMLDivElement>();
  let error = $state("");
  let busy = $state(false);
  let pay = $state<null | { mode: "new" | "link"; amount: string; settled: string; when: string; txId: string; candidates: any[] }>(null);
  // Shown when NBP could not be reached at issue time: the owner types the rate from the NBP table.
  let fxForm = $state<null | { message: string; rate: string; tableNo: string; date: string }>(null);
  const cur = $derived(inv?.currency ?? "PLN");
  // Issued outside the app: no document, KSeF or corrections of ours; the uploaded file is the original.
  const imported = $derived(inv?.origin === "imported");
  // Deleted issued invoices stay readable until restored; nothing on them can change.
  const deleted = $derived(!!inv?.deletedAt);
  const foreign = $derived(cur !== "PLN");
  const period = $derived(inv?.servicePeriod);
  const income = $derived(inv?.income);
  const legacyUsd = $derived(cur === "USD" && !period && !imported && inv?.kind === "vat");
  const correctedPeriod = $derived(period && inv.corrections?.some((c: any) => c.status === "issued"));
  const incomeReady = $derived(period?.incomeMethod === "accrual" && income?.status === "ready" && income.fx && income.netPlnMinor != null);
  const incomePending = $derived(period?.incomeMethod === "accrual" && income?.status === "pending" && inv.status === "issued");
  const incomeReview = $derived(period && (period.incomeMethod !== "accrual" || income?.status === "review"));
  let incomeFxError = $state("");
  // Invoice amounts in the invoice currency; ledger amounts (transactions) stay in PLN via pln().
  const money = (m: number | null | undefined) => pln(m, cur);

  async function load() {
    manual = false;
    error = "";
    const request = ++loadId;
    activeEnv = null;
    detailsReady = false;
    try {
      const invoice = await get(`/invoicing/invoices/${id}`);
      if (request !== loadId) return;
      // The invoice carries stored evidence. Secondary reads must not hide it, even when they hang.
      inv = invoice;
      activeEnv = environment(invoice.activeKsefEnvironment);
      liveSeller = null;
      const issuedHere = invoice.status === "issued" && invoice.origin !== "imported";
      ksef = issuedHere ? invoice.ksef : null;
      if (issuedHere) {
        const delivery = await get(`/invoicing/invoices/${id}/ksef`);
        if (request !== loadId) return;
        ksef = delivery;
      } else if (invoice.status === "draft") {
        const profile = await get("/invoicing/seller");
        if (request !== loadId) return;
        liveSeller = profile.seller ?? null;
      }
      detailsReady = true;
    } catch (e) {
      if (request === loadId) error = errorText(e);
    }
  }
  $effect(() => {
    id;
    incomeFxError = "";
    load();
  });

  async function act(f: () => Promise<unknown>, onError?: (e: unknown) => void) {
    busy = true;
    error = "";
    try {
      await f();
      await load();
    } catch (e) {
      if (onError) onError(e);
      else error = e instanceof ApiFailure && e.code === "ksef_original_not_accepted" ? ORIGINAL_REQUIRED : errorText(e);
    } finally {
      busy = false;
    }
  }

  function retryIncomeFx() {
    incomeFxError = "";
    return act(() => post(`/invoicing/invoices/${id}/income-fx`, { version: inv.version }), (e) => {
      if (e instanceof ApiFailure && e.status === 503) incomeFxError = "Kurs NBP dla przychodu nie jest jeszcze dostępny. Spróbuj ponownie później.";
      else if (e instanceof ApiFailure && e.status === 409) incomeFxError = "Dane faktury się zmieniły. Odśwież stronę i spróbuj ponownie.";
      else incomeFxError = errorText(e);
    });
  }

  // The public URL is returned only when the link is made; it is not kept anywhere after this page.
  let shareUrl = $state("");
  let dragOver = $state(false);
  const ATTACH_ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";
  const EVENT_LABELS: Record<string, string> = {
    created: "Utworzono szkic",
    issued: "Wystawiono",
    edited: "Edytowano wystawioną fakturę",
    duplicated: "Wystawiono podobną",
    ksef_sent: "Dodano do kolejki KSeF",
    ksef_accepted: "KSeF przyjął",
    ksef_rejected: "KSeF odrzucił",
    pdf_downloaded: "Pobrano PDF",
    html_downloaded: "Pobrano HTML",
    payment_added: "Dodano płatność",
    payment_removed: "Odłączono płatność",
    share_enabled: "Włączono link publiczny",
    share_disabled: "Wyłączono link publiczny",
    attachment_added: "Dodano załącznik",
    attachment_removed: "Usunięto załącznik",
    deleted: "Usunięto fakturę",
    restored: "Przywrócono fakturę",
  };
  const SOURCE_LABELS: Record<string, string> = { web: "aplikacja", api: "API", worker: "automat KSeF" };
  const when = (iso: string) => new Date(iso).toLocaleString("pl-PL", { timeZone: "Europe/Warsaw", dateStyle: "short", timeStyle: "short" });
  const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} kB`);

  async function addFiles(files: FileList | null | undefined) {
    if (!files?.length) return;
    await act(async () => {
      for (const f of Array.from(files)) await upload(`/invoicing/invoices/${id}/attachments`, f);
    });
  }
  async function removeAttachment(a: { id: string; fileName: string }) {
    if (await ask(`Usunąć załącznik ${a.fileName}?`)) act(() => del(`/invoicing/invoices/${id}/attachments/${a.id}`));
  }
  async function makeShare() {
    if (inv.share?.active && !(await ask("Wygenerować nowy link? Stary przestanie działać."))) return;
    await act(async () => {
      shareUrl = (await post<{ url: string }>(`/invoicing/invoices/${id}/share`, {})).url;
    });
  }
  async function stopShare() {
    if (!(await ask("Wyłączyć link publiczny?"))) return;
    await act(async () => {
      await del(`/invoicing/invoices/${id}/share`);
      shareUrl = "";
    });
  }

  async function issue() {
    busy = true;
    error = "";
    try {
      await post(`/invoicing/invoices/${id}/issue`, {});
      fxForm = null;
      await load();
    } catch (e) {
      if (e instanceof ApiFailure && e.code === "fx_unavailable") {
        const expected = (e.details as any)?.expected;
        if (period?.vatMethod === "income" || expected > today) {
          error = "Nie udało się pobrać kursu do dokumentu. Spróbuj ponownie po publikacji właściwej tabeli NBP.";
        } else {
          const message = expected ? `Podaj dane z tabeli NBP z ${plDate(expected)}.` : "Nie udało się pobrać kursu do dokumentu. Wpisz dane z właściwej tabeli NBP.";
          fxForm = { message, rate: "", tableNo: "", date: "" };
        }
      } else error = errorText(e);
    } finally {
      busy = false;
    }
  }
  function issueManualFx(e: Event) {
    e.preventDefault();
    if (!fxForm) return;
    const fx = { rate: fxForm.rate.trim().replace(",", "."), tableNo: fxForm.tableNo.trim(), date: fxForm.date };
    act(async () => {
      await post(`/invoicing/invoices/${id}/issue`, { fx });
      fxForm = null;
    }, (err) => {
      const expected = err instanceof ApiFailure && (err.details as any)?.expected;
      if (expected && fxForm) fxForm.message = `Sprawdź dane z tabeli NBP z ${plDate(expected)}.`;
      else error = errorText(err);
    });
  }
  async function markPaid() {
    if (foreign) return openPay("new");
    const ok = await ask({ title: "Oznaczyć jako zapłaconą?", body: `Utworzy wpływ ${money(remaining)} z dzisiejszą datą: „Płatność ${inv.number}”.`, ok: "Oznacz jako zapłaconą" });
    if (ok) act(() => post(`/invoicing/invoices/${id}/payments`, { newTransaction: { amountMinor: remaining, occurredAt: new Date().toISOString(), description: `Płatność ${inv.number}` } }));
  }
  async function duplicate() {
    busy = true;
    error = "";
    try {
      const d = await post(`/invoicing/invoices/${id}/duplicate`, {});
      go(`invoices/${d.id}/edit`);
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }
  const sendKsef = () => act(() => post(`/invoicing/invoices/${id}/ksef`));

  async function refreshAfterManual(receipt?: Receipt) {
    // Keep send/edit locked even if refreshing the invoice after confirmation fails.
    if (receipt) ksef = { ...receipt, state: "accepted", deliveryMethod: "manual", upoAvailable: true };
    busy = true;
    await load();
    busy = false;
    await tick();
    acceptedNotice?.focus();
  }

  // Fetch first so a rejected export is shown on the invoice, not saved as a JSON file.
  async function downloadXml() {
    const invoice = inv;
    busy = true;
    error = "";
    try {
      const xml = await get<string>(`/invoicing/invoices/${invoice.id}/ksef/xml`);
      const link = document.createElement("a");
      link.download = invoiceFileName(invoice.number, "xml");
      link.href = URL.createObjectURL(new Blob([xml], { type: "application/xml;charset=utf-8" }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (e) {
      if (e instanceof ApiFailure && e.code === "ksef_original_not_accepted") error = ORIGINAL_REQUIRED;
      else if (e instanceof ApiFailure && e.code === "conflict") error = "Korekta nie uwzględnia stanu potwierdzonego w KSeF. Sprawdź przyjęcie wcześniejszych korekt.";
      else if (e instanceof ApiFailure && e.status === 503) error = "Serwer nie może sprawdzić zgodności XML ze schematem FA(3). Plik nie został pobrany.";
      else if (e instanceof ApiFailure && e.code === "invoice_type_unsupported") error = "Eksport XML do KSeF nie obsługuje jeszcze sprzedawców zwolnionych z VAT.";
      else if (e instanceof ApiFailure && (e.details as any)?.field === "buyerAccountsForTax") error = errorText(e);
      else if (e instanceof ApiFailure && e.status === 422) error = "Dane faktury nie spełniają wymagań KSeF (FA(3)). Sprawdź dane stron i pozycje faktury.";
      else error = errorText(e);
    } finally {
      busy = false;
    }
  }

  // What deleting means differs: a draft is gone, an issued invoice is only hidden and keeps its number.
  function deleteText(): { title: string; body: string; ok: string } {
    if (inv.status === "draft") return { title: "Usunąć szkic?", body: "Tego nie można cofnąć.", ok: "Usuń szkic" };
    const title = `Usunąć fakturę ${inv.number}?`;
    const undo = inv.kind === "correction" && kstate === "queued"
      ? `Przywrócenie może wznowić wysyłkę do KSeF ${targetLabel}, jeśli środowisko, sprzedawca i podstawa korekty na to pozwolą.`
      : "Możesz ją przywrócić z listy Usunięte.";
    if (imported) return { title, body: `Faktura wystawiona poza aplikacją zniknie z listy i należności. Wczytany plik zostaje. ${undo}`, ok: "Usuń fakturę" };
    if (kstate === "accepted")
      return { title, body: `Ukrycie nie zmienia przyjęcia w KSeF ${targetLabel}. Faktura zniknie z listy, należności i propozycji z banku. Numer zostaje zajęty. ${undo}`, ok: "Ukryj fakturę" };
    const queued = kstate === "queued" ? ` Wysyłka do KSeF ${targetLabel} zostanie wstrzymana.` : "";
    return { title, body: `Numer ${inv.number} zostanie luką w numeracji, bo nie będzie użyty ponownie. Faktura zniknie z listy, należności i propozycji z banku.${queued} ${undo}`, ok: "Usuń fakturę" };
  }
  async function removeInvoice() {
    if (!(await ask({ ...deleteText(), danger: true }))) return;
    busy = true;
    error = "";
    try {
      const r = await del<{ mode: string }>(`/invoicing/invoices/${id}`);
      if (r.mode === "draft") go("invoices");
      else await load();
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }
  async function restore() {
    if (!detailsReady || (inv.ksef?.cancelled && !(await confirmRestore(target)))) return;
    busy = true;
    error = "";
    try {
      await post(`/invoicing/invoices/${id}/restore`, {});
      await load();
    } catch (e) {
      error = e instanceof ApiFailure && e.code === "invoice_deleted" ? "Najpierw przywróć fakturę, którą ta korekta koryguje." : errorText(e);
    } finally {
      busy = false;
    }
  }
  async function removePayment(pid: string) {
    const ok = await ask({ title: "Odłączyć płatność?", body: "Wpływ zostaje we wpisach, a kwota wraca do należności tej faktury.", ok: "Odłącz", danger: true });
    if (ok) act(() => del(`/invoicing/invoices/${id}/payments/${pid}`));
  }

  async function openPay(mode: "new" | "link") {
    const remaining = inv.settlement?.remainingMinor ?? 0;
    let candidates: any[] = [];
    if (mode === "link") {
      try {
        const months = [currentMonth(), inv.issueDate.slice(0, 7)];
        const lists = await Promise.all([...new Set(months)].map((m) => get(`/transactions?month=${m}`)));
        candidates = lists.flatMap((l) => l.transactions).filter((t: any) => t.direction === "income" && !t.voidedAt && t.amountMinor - (t.allocatedMinor ?? 0) > 0);
      } catch (e) {
        error = errorText(e);
        return;
      }
    }
    const asText = (m: number) => (m / 100).toFixed(2).replace(".", ",");
    // For a foreign invoice the PLN amount is what arrived on the account; the owner types it.
    pay = { mode, amount: foreign ? "" : asText(remaining), settled: foreign ? asText(remaining) : "", when: localNow(), txId: "", candidates };
  }

  function submitPay(e: Event) {
    e.preventDefault();
    if (!pay) return;
    const p = pay;
    const amountMinor = parseMoney(p.amount);
    if (amountMinor == null || amountMinor <= 0) {
      error = "Podaj kwotę, np. 12,34.";
      return;
    }
    const settledMinor = foreign ? parseMoney(p.settled) : null;
    if (foreign && (settledMinor == null || settledMinor <= 0)) {
      error = `Podaj kwotę w ${cur}, np. 12,34.`;
      return;
    }
    const extra = foreign ? { settledMinor } : {};
    act(async () => {
      if (p.mode === "new") await post(`/invoicing/invoices/${id}/payments`, { newTransaction: { amountMinor, occurredAt: warsawToIso(p.when), description: `Płatność ${inv.number}` }, ...extra });
      else await post(`/invoicing/invoices/${id}/payments`, { transactionId: p.txId, amountMinor, ...extra });
      pay = null;
    });
  }

  const KSEF_TEXT: Record<string, string> = {
    not_sent: "Nie wysłano",
    queued: "W kolejce do wysłania",
    submitted: "Wysłana, czekamy na KSeF",
    accepted: "Przyjęta przez KSeF",
    rejected: "Odrzucona przez KSeF",
    needs_reconciliation: "Wymaga sprawdzenia. Nie wysyłamy ponownie automatycznie.",
  };
  const PAY_TEXT: Record<string, string> = { transfer: "Przelew", cash: "Gotówka", card: "Karta" };
  const rateText = (r: string) => (r === "zw" ? "zw." : r.startsWith("np") ? r : `${r}%`);
  const dateTimeText = (iso: string) =>
    new Intl.DateTimeFormat("pl-PL", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Warsaw" }).format(new Date(iso));
  const sellerInfo = $derived(inv?.sellerSnapshot ?? liveSeller);
  // An issued correction holds the delta as its totals; the lines table sums the state after correction.
  const hasLumpSum = $derived(!!inv?.lines?.some((l: any) => l.lumpSumRate));
  const outsideVat = $derived(inv?.lines?.length && inv.lines.every((l: any) => l.vatRate.startsWith("np")));
  const linesTotal = $derived(inv?.totals?.after ?? inv?.totals ?? { netMinor: 0, vatMinor: 0, grossMinor: 0 });
  const SETTLE: Record<string, string> = { unpaid: "Nieopłacona", partially_paid: "Opłacona częściowo", paid: "Opłacona", nothing_due: "Brak należności" };
  const today = warsawDay(new Date());
  const remaining = $derived(inv?.settlement?.remainingMinor ?? 0);
  const overdueDays = $derived(inv && inv.status === "issued" && remaining > 0 && inv.dueDate && inv.dueDate < today ? daysBetween(inv.dueDate, today) : 0);
  const kstate = $derived(ksef?.state ?? inv?.ksef?.state ?? "not_sent");
  const invoiceEnv = $derived(environment(inv?.environment));
  const target = $derived(statusEnvironment(kstate, invoiceEnv, ksef?.environment ?? inv?.ksef?.environment));
  const targetLabel = $derived(envLabel(target));
  const matchesEnv = $derived(!!activeEnv && activeEnv === invoiceEnv && target === invoiceEnv);
  const inScope = $derived(detailsReady && matchesEnv);
  const stoppedSend = $derived((kstate === "rejected" && ksef?.job?.state === "done") ||
    (kstate === "needs_reconciliation" && ksef?.statusCode === 440 && ksef.job?.state === "held"));
  const showBuyerTax = $derived(!!inv && !imported && hasNpI(inv.lines, inv.beforeHasNpI));
  const missingBuyerTax = $derived(showBuyerTax && inv.buyerAccountsForTax == null);
  const paused = $derived(kstate === "queued" && !!(ksef?.cancelledAt ?? ksef?.cancelled));
  const jobHeld = $derived(ksef?.job?.state === "held" || ksef?.held);
  const held = $derived(kstate === "queued" && jobHeld);
  const upoHeld = $derived(kstate === "accepted" && jobHeld && !ksef?.upoAvailable);
  const cancelledBeforeSend = $derived(paused && ksef.job?.state === "done" && !ksef.sessionReference && !ksef.invoiceReference);
  const canConfirm = $derived(inScope && inv?.status === "issued" && inv.origin === "app" && !deleted && ((ksef?.state === "not_sent" && !missingBuyerTax) || stoppedSend || cancelledBeforeSend));
  const confirmedManually = $derived(kstate === "accepted" && (ksef?.deliveryMethod ?? inv?.ksef?.deliveryMethod) === "manual");
  const waitingForSeller = $derived(kstate === "queued" && !paused && !!ksef?.job?.sellerBlockedAt);
  const delayed = $derived(ksef?.job?.state === "pending" && Date.now() - Date.parse(ksef.job.runAt) > 15 * 60_000);
  const ksefStatus = $derived(paused || held ? "Wysyłka wstrzymana" : waitingForSeller ? "Sprawdź dane sprzedawcy" : KSEF_TEXT[kstate] ?? kstate);
  const shortDate = (d: string | null | undefined) => (d ? new Intl.DateTimeFormat("pl-PL", { day: "2-digit", month: "2-digit", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`)) : "");

  // Steps follow the record: draft, issued, KSeF, paid. Corrections and zero-due invoices have no payment step.
  const steps = $derived.by(() => {
    if (!inv) return [];
    const issued = inv.status === "issued";
    if (imported) {
      const paid = inv.settlement?.status === "paid";
      return [
        { label: "Wczytana", sub: shortDate(inv.issueDate), state: "done" },
        { label: "Zapłacona", sub: paid ? "" : `termin ${shortDate(inv.dueDate)}`, state: paid ? "done" : "now" },
      ];
    }
    const ks = kstate === "accepted" ? "done" : kstate === "rejected" || kstate === "needs_reconciliation" ? "err" : issued ? "now" : "todo";
    const out = [
      { label: "Szkic", sub: "", state: issued ? "done" : "now" },
      { label: "Wystawiona", sub: issued ? shortDate(inv.issueDate) : "", state: issued ? "done" : "todo" },
      { label: `KSeF ${targetLabel}`, sub: issued ? ksefStatus.split(".")[0] : "", state: ks },
    ];
    // Drafts have no settlement yet; a VAT draft will still need paying.
    if ((inv.settlement && inv.settlement.status !== "nothing_due") || (inv.status === "draft" && inv.kind === "vat")) {
      const paid = inv.settlement?.status === "paid";
      out.push({ label: "Zapłacona", sub: paid || !issued ? "" : `termin ${shortDate(inv.dueDate)}`, state: paid ? "done" : issued && ks !== "now" ? "now" : "todo" });
    }
    return out;
  });

  // One next action, in the order the owner has to deal with them.
  const next = $derived.by(() => {
    if (!inv) return null;
    if (inv.deletedAt)
      return {
        tone: "warn",
        title: "Faktura usunięta",
        body: `Ukryta ${when(inv.deletedAt)}. Nie ma jej na liście, w należnościach ani w propozycjach z banku. Numer pozostaje zajęty.${inv.ksef?.cancelled ? " Po przywróceniu wysyłka zostanie wznowiona tylko wtedy, gdy środowisko i dane sprzedawcy na to pozwolą. W przypadku korekty najpierw sprawdzimy jej podstawę." : kstate === "accepted" ? ` Przyjęcie w KSeF ${targetLabel} pozostaje w historii.` : ""}`,
      };
    if (!imported && (!invoiceEnv || target !== invoiceEnv))
      return { tone: "warn", title: "Sprawdź środowisko KSeF", body: `Faktura: ${envLabel(invoiceEnv)}. Zgłoszenie: ${targetLabel}. Nie wysyłaj dokumentu ponownie. Zweryfikuj dane zgłoszenia.` };
    if (!imported && !activeEnv)
      return { tone: "warn", title: "Nie potwierdzono aktywnego środowiska KSeF", body: "Odśwież fakturę przed dalszymi działaniami." };
    if (!imported && !matchesEnv)
      return {
        tone: "warn",
        title: `Faktura: ${targetLabel}. Aktywne środowisko: ${envLabel(activeEnv)}.`,
        body: target === "prod" ? "To dokument produkcyjny. Zmiana środowiska nie zmienia jego statusu w PROD."
          : `Status w ${targetLabel} nie potwierdza przyjęcia w PROD. Nie używaj XML ani UPO z ${targetLabel} w PROD.`,
      };
    if (!imported && !detailsReady) return error
      ? { tone: "warn", title: "Nie udało się odświeżyć danych", body: "Przed dalszymi działaniami odśwież fakturę." }
      : null;
    if (upoHeld) return null;
    if (missingBuyerTax && inv.status === "draft")
      return { tone: "warn", title: "Uzupełnij rozliczenie podatku dla np I", body: "Przed wystawieniem faktury wybierz „Edytuj” i wskaż, czy nabywca musi rozliczyć VAT lub podobny podatek od pozycji np I." };
    if (inv.status === "draft") return { tone: "", title: "Szkic, jeszcze nie faktura", body: "Wystawienie nadaje numer i zamraża dokument. Saldo się nie zmienia." };
    if (imported) {
      if (remaining > 0) return { tone: overdueDays ? "warn" : "", title: `Czeka na płatność ${money(remaining)}`, body: "Faktura wystawiona poza aplikacją. Gdy pieniądze wpłyną, dodaj płatność albo powiąż wpływ, który już jest we wpisach." };
      return { tone: "ok", title: inv.settlement?.status === "paid" ? "Opłacona" : "Gotowe", body: "Nic więcej do zrobienia." };
    }
    if (missingBuyerTax && (kstate === "not_sent" || kstate === "queued"))
      return {
        tone: "warn",
        title: "Brak informacji o rozliczeniu podatku dla np I",
        body: inv.editable
          ? "Jeśli KSeF przyjął fakturę wysłaną ręcznie, nie edytuj jej ani nie wysyłaj ponownie. W przeciwnym razie wybierz „Edytuj” i wskaż, czy nabywca musi rozliczyć VAT lub podobny podatek."
          : "Nie można już edytować tej faktury. Sprawdź adnotację na dokumencie i status w KSeF przed dalszymi działaniami.",
      };
    if (stoppedSend) return { tone: "warn", title: kstate === "rejected" ? "KSeF odrzucił wysyłkę z InOut" : "KSeF zgłosił duplikat",
      body: "Jeśli KSeF przyjął ten sam XML wysłany ręcznie, wczytaj UPO. Nie wysyłaj faktury ponownie." };
    if (held && inv.kind === "correction") return { tone: "warn", title: "Wysyłka korekty wstrzymana",
      body: "Sprawdź stan wcześniejszych korekt. Ukrycie tej korekty anuluje kolejkę. Przywrócenie wznowi ją tylko wtedy, gdy kwoty będą zgodne z KSeF." };
    if (paused) return { tone: "warn", title: "Wysyłka do KSeF wstrzymana", body: cancelledBeforeSend
      ? "Jeśli KSeF przyjął XML wysłany ręcznie, wczytaj UPO zamiast wznawiać wysyłkę. Przed wznowieniem sprawdź środowisko i dane sprzedawcy."
      : "Przywrócono fakturę bez wysyłki. Sprawdź środowisko i potwierdzone dane sprzedawcy przed wznowieniem." };
    if (waitingForSeller) return { tone: "warn", title: "KSeF czeka na potwierdzenie danych", body: "Porównaj dane sprzedawcy na fakturze z danymi w ustawieniach. Wysyłka ruszy po potwierdzeniu zgodnych danych." };
    if (delayed) return { tone: "warn", title: "Opóźniona obsługa KSeF", body: "Sprawdź, czy działa usługa KSeF dla środowiska i NIP tej faktury. Nie wysyłaj jej ponownie." };
    if (kstate === "rejected") return { tone: "bad", title: "KSeF odrzucił fakturę", body: ksef?.statusDescription ?? "Sprawdź przyczynę i wystaw korektę albo nową fakturę." };
    if (kstate === "needs_reconciliation") return { tone: "warn", title: "KSeF wymaga sprawdzenia", body: KSEF_TEXT.needs_reconciliation! };
    if (kstate === "not_sent") {
      return { tone: "", title: "Wyślij fakturę do KSeF lub potwierdź ręczną wysyłkę", body: `Środowisko ${environmentName(inv.environment)}. Jeśli KSeF już przyjął XML, nie edytuj faktury ani nie wysyłaj jej ponownie. Wczytaj UPO, aby zapisać numer KSeF.` };
    }
    if (remaining > 0)
      return overdueDays
        ? { tone: "warn", title: `Czeka na płatność ${money(remaining)}`, body: `Termin minął ${overdueDays === 1 ? "wczoraj" : `${overdueDays} dni temu`}. Gdy pieniądze wpłyną, dodaj płatność albo powiąż wpływ, który już jest we wpisach.` }
        : { tone: "", title: `Czeka na płatność ${money(remaining)}`, body: `Termin ${shortDate(inv.dueDate)}. Faktura to należność, nie wpływ. Wpływ pojawi się po dodaniu płatności.` };
    if (kstate === "queued" || kstate === "submitted") return { tone: "", title: KSEF_TEXT[kstate]!, body: "Status odświeży się sam po ponownym otwarciu. Możesz też odświeżyć teraz." };
    if (incomePending) return { tone: "warn", title: "Brak kursu przychodu", body: "W sekcji przeliczenia na PLN możesz ponownie pobrać kurs NBP." };
    if (incomeReview) return { tone: "warn", title: "PIT wymaga weryfikacji", body: "Sprawdź datę i kurs przychodu z księgowością." };
    return { tone: "ok", title: inv.settlement?.status === "paid" ? "Opłacona" : "Gotowe", body: "Nic więcej do zrobienia." };
  });
</script>

{#if correcting && inv && inScope}
  <InvoiceEditor correctionOf={inv} onDone={(cid) => go(cid ? `invoices/${cid}` : `invoices/${id}`)} />
{:else}
  <div class="ph">
    <h1 data-testid="invoice-number">{inv?.number ?? "Szkic faktury"}</h1>
    {#if inv}
      <div class="tags">
        {#if inv.settlement}<span class="badge {inv.settlement.status === 'paid' ? 'b-green' : inv.settlement.status === 'partially_paid' ? 'b-blue' : inv.settlement.status === 'nothing_due' ? 'b-gray' : 'b-orange'}" data-testid="settlement">{SETTLE[inv.settlement.status]}</span>
        {:else if inv.status === "draft"}<span class="badge b-gray">Szkic</span>{/if}
        {#if overdueDays}<span class="badge b-red">{overdueDays} {overdueDays === 1 ? "dzień" : "dni"} po terminie</span>{/if}
        {#if imported}<span class="badge b-gray" data-testid="imported-badge">Wczytana</span>
        {:else}
          <span class="badge b-gray">Faktura: {envLabel(invoiceEnv)}</span>
          {#if activeEnv}<span class="badge b-blue" data-testid="active-ksef">Aktywne: KSeF {envLabel(activeEnv)}</span>{/if}
        {/if}
        {#if inv.kind === "correction"}<span class="badge b-orange">Korekta</span>{/if}
      </div>
    {/if}
  </div>
  <div class="wrap">
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if inv}
      <section class="card" style="margin-top:0" aria-label="Etapy faktury">
        <ol class="steps" style="list-style:none;margin:0" data-testid="steps">
          {#each steps as s, i}
            <li class="step {s.state}" aria-current={s.state === "now" ? "step" : undefined}>
              <span class="dot" aria-hidden="true">{s.state === "done" ? "✓" : s.state === "err" ? "!" : i + 1}</span>
              <span class="lbl">{s.label}{#if s.sub}<small>{s.sub}</small>{/if}</span>
            </li>
          {/each}
        </ol>
      </section>

      {#if confirmedManually && ksef}
        <div class="alert mt" class:ok={target === "prod" && inScope} role="status" tabindex="-1" bind:this={acceptedNotice} data-testid="manual-accepted">
          <span class="grow" style="overflow-wrap:anywhere">
            <b>KSeF {targetLabel} przyjął fakturę wysłaną ręcznie</b>
            <span class="num">Numer KSeF {targetLabel}: {ksef.ksefNumber}</span>
            {#if ksef.acceptedAt} · Przyjęto {dateTimeText(ksef.acceptedAt)}{/if}
            {#if ksef.upoAvailable} · <a class="link" href="/api/v1/invoicing/invoices/{id}/ksef/upo" download>Pobierz UPO ({targetLabel})</a>{/if}
          </span>
        </div>
      {/if}
      {#if upoHeld}
        <div class="alert warn mt" role="alert" data-testid="upo-held">
          <span class="grow"><b>Brak UPO z KSeF {targetLabel}</b><span class="sec">Faktura została przyjęta, ale pobieranie UPO wstrzymano. Sprawdź potwierdzenie. Nie wysyłaj faktury ponownie.</span></span>
        </div>
      {/if}
      {#if next}
        <div class="alert {next.tone} mt" data-testid={deleted ? "deleted-banner" : "next"}>
          <span class="grow"><b>{next.title}</b><span class="sec">{next.body}</span></span>
        </div>
      {/if}
      <div class="actions" style="margin-bottom:16px">
        {#if deleted}
          <button class="btn" disabled={busy || !detailsReady} onclick={restore} data-testid="restore">Przywróć</button>
          {#if imported}
            {#if inv.sourceUploadId}<a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/issued-uploads/{inv.sourceUploadId}/file" target="_blank" rel="noopener" data-testid="imported-original">Oryginał</a>{/if}
          {:else}
            <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/pdf" download data-testid="download-pdf">Pobierz PDF</a>
            <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/document" download data-testid="download">Pobierz HTML</a>
          {/if}
        {:else if inv.status === "draft"}
          <button class="btn" disabled={!inScope || busy || missingBuyerTax} onclick={issue} data-testid="issue">Wystaw fakturę</button>
          <button class="btn" class:secondary={!missingBuyerTax} onclick={() => go(`invoices/${id}/edit`)} data-testid="edit-draft">Edytuj</button>
          <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/preview" target="_blank" rel="noopener">Podgląd</a>
          <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/pdf?inline=1" target="_blank" rel="noopener">Podgląd PDF</a>
        {:else if imported}
          {#if remaining > 0 && !pay}
            <button class="btn" disabled={busy} onclick={() => openPay("new")} data-testid="pay-new">Dodaj płatność</button>
            <button class="btn secondary" disabled={busy} onclick={() => openPay("link")} data-testid="pay-link">Powiąż istniejący wpływ</button>
          {/if}
          {#if inv.sourceUploadId}<a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/issued-uploads/{inv.sourceUploadId}/file" target="_blank" rel="noopener" data-testid="imported-original">Oryginał</a>{/if}
        {:else}
          {#if inScope && paused}<button class="btn" disabled={busy || manual || missingBuyerTax} onclick={sendKsef} data-testid="resume-ksef">Wznów wysyłkę do KSeF</button>{/if}
          {#if inScope && kstate === "not_sent"}<button class="btn" disabled={busy || manual || missingBuyerTax} onclick={sendKsef} data-testid="send-ksef">Wyślij do KSeF</button>{/if}
          <button class="btn secondary" disabled={busy || (missingBuyerTax && kstate === "not_sent")} onclick={downloadXml} data-testid="download-xml">{kstate === "not_sent" ? "Pobierz XML do KSeF" : "Pobierz XML KSeF"} ({targetLabel})</button>
          {#if canConfirm}
            <button class="btn secondary" disabled={busy} aria-haspopup="dialog" onclick={() => { error = ""; manual = true; }} data-testid="manual-ksef">Potwierdź ręczną wysyłkę…</button>
          {/if}
          {#if inScope && inv.editable && !confirmedManually}<button class="btn secondary" disabled={busy || manual} onclick={() => go(`invoices/${id}/edit`)} data-testid="edit-issued">Edytuj</button>{/if}
          {#if remaining > 0 && !pay}
            <button class="btn" class:secondary={kstate === "not_sent"} disabled={busy} onclick={() => openPay("new")} data-testid="pay-new">Dodaj płatność</button>
            <button class="btn secondary" disabled={busy} onclick={() => openPay("link")} data-testid="pay-link">Powiąż istniejący wpływ</button>
          {/if}
          {#if kstate !== "not_sent" && kstate !== "accepted"}<button class="btn secondary" disabled={busy} onclick={load}>Odśwież status KSeF</button>{/if}
          <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/pdf" download data-testid="download-pdf">Pobierz PDF</a>
          <a class="btn secondary" style="text-decoration:none" href="/api/v1/invoicing/invoices/{id}/document" download data-testid="download">Pobierz HTML</a>
          {#if inv.kind === "vat" && remaining > 0 && !pay}<button class="btn secondary" disabled={busy} onclick={markPaid} data-testid="mark-paid">Oznacz jako zapłaconą</button>{/if}
          {#if inScope && inv.kind === "vat"}<button class="btn secondary" onclick={() => go(`invoices/${id}/correct`)}>Wystaw korektę</button>{/if}
          {#if inScope && inv.kind === "vat"}<button class="btn secondary" disabled={busy} onclick={duplicate} data-testid="duplicate">Wystaw podobną</button>{/if}
        {/if}
        {#if !deleted}<button class="btn secondary" style="color:var(--bad)" disabled={busy} onclick={removeInvoice} data-testid="delete-invoice">Usuń</button>{/if}
      </div>

      {#if manual && canConfirm}
        <ManualKsef invoice={inv} formatTime={dateTimeText} onCancel={() => (manual = false)} onRefresh={refreshAfterManual} />
      {/if}

      {#if fxForm}
        <form class="card" onsubmit={issueManualFx} style="margin-bottom:16px" data-testid="fx-form">
          <h2 class="card-h">Kurs NBP do dokumentu</h2>
          <div class="card-b">
            <p class="error" role="alert">{fxForm.message}</p>
            <div class="field"><label for="fxr">Kurs {cur}/PLN</label><input id="fxr" inputmode="decimal" placeholder="3,9876" bind:value={fxForm.rate} required data-testid="fx-rate" /></div>
            <div class="field"><label for="fxt">Numer tabeli</label><input id="fxt" placeholder="231/A/NBP/2026" bind:value={fxForm.tableNo} required data-testid="fx-table" /></div>
            <div class="field"><label for="fxd">Data tabeli</label><input id="fxd" type="date" bind:value={fxForm.date} required data-testid="fx-date" /></div>
            <div class="actions">
              <button class="btn" type="submit" disabled={busy || missingBuyerTax} data-testid="fx-issue">Wystaw z tym kursem</button>
              <button class="btn secondary" type="button" onclick={() => (fxForm = null)}>Anuluj</button>
            </div>
          </div>
        </form>
      {/if}

      {#if pay}
        <form class="card" onsubmit={submitPay} style="margin-bottom:16px" data-testid="pay-form">
          <h2 class="card-h">{pay.mode === "new" ? "Dodaj płatność" : "Powiąż istniejący wpływ"}</h2>
          <div class="card-b">
            {#if pay.mode === "link"}
              <div class="field">
                <label for="tx">Wpływ</label>
                <select id="tx" bind:value={pay.txId} required data-testid="pay-tx">
                  <option value="">Wybierz…</option>
                  {#each pay.candidates as t}<option value={t.id}>{t.description || "Wpływ"} · {pln(t.amountMinor - (t.allocatedMinor ?? 0))} wolne</option>{/each}
                </select>
                {#if !pay.candidates.length}<p class="footnote sec" style="margin-top:4px">Brak wolnych wpływów w tym i w miesiącu wystawienia.</p>{/if}
              </div>
            {:else}
              <div class="field"><label for="pw">Kiedy wpłynęło</label><input id="pw" type="datetime-local" bind:value={pay.when} /></div>
            {/if}
            <div class="field"><label for="pa">{foreign ? "Kwota w PLN" : "Kwota"}</label><input id="pa" inputmode="decimal" bind:value={pay.amount} data-testid="pay-amount" /></div>
            {#if foreign}<div class="field"><label for="ps">Kwota w {cur}</label><input id="ps" inputmode="decimal" bind:value={pay.settled} data-testid="pay-settled" /></div>{/if}
            <p class="footnote sec">{pay.mode === "new" ? `Utworzy wpływ „Płatność ${inv.number}”. Częściowa kwota zostawi resztę jako należność.` : "Powiązanie nie zwiększa przychodów drugi raz."}</p>
            <div class="actions">
              <button class="btn" type="submit" disabled={busy} data-testid="pay-save">Zapisz płatność</button>
              <button class="btn secondary" type="button" onclick={() => (pay = null)}>Anuluj</button>
            </div>
          </div>
        </form>
      {/if}

      <div class="g2">
        <div>
          <section class="card" style="margin-top:0" data-testid="client-card">
            <h2 class="card-h">Klient</h2>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>Nazwa</dt><dd>{inv.buyerName}</dd></div>
              {#if inv.buyerSnapshot}
                {#if inv.buyerSnapshot.addressLine1 || inv.buyerSnapshot.addressLine2}<div><dt>Adres</dt><dd>{inv.buyerSnapshot.addressLine1}{#if inv.buyerSnapshot.addressLine2}<span style="display:block">{inv.buyerSnapshot.addressLine2}</span>{/if}</dd></div>{/if}
                {#if inv.buyerSnapshot.countryCode && inv.buyerSnapshot.countryCode !== "PL"}<div><dt>Kraj</dt><dd>{inv.buyerSnapshot.countryCode}</dd></div>{/if}
                {#if inv.buyerSnapshot.nip}<div><dt>NIP</dt><dd class="num">{inv.buyerSnapshot.nip}</dd></div>
                {:else if inv.buyerSnapshot.taxId}<div><dt>{inv.buyerSnapshot.kind === "eu" ? "VAT UE" : `ID (${inv.buyerSnapshot.countryCode})`}</dt><dd class="num">{displayTaxId(inv.buyerSnapshot)}</dd></div>{/if}
              {/if}
            </dl>
          </section>

          <section class="card mt" data-testid="terms-card">
            <h2 class="card-h">Terminy{#if overdueDays}<span class="badge b-red" data-testid="overdue">PO TERMINIE</span>{/if}</h2>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>Termin zapłaty</dt><dd class="num">{plDate(inv.dueDate)}</dd></div>
              <div><dt>Data wystawienia</dt><dd class="num">{plDate(inv.issueDate)}</dd></div>
              <div><dt>Data sprzedaży</dt><dd class="num">{plDate(inv.saleDate)}</dd></div>
              {#if period}<div><dt>Okres rozliczeniowy</dt><dd class="num" data-testid="invoice-service-period">od {plDate(period.from)} do {plDate(period.to)}</dd></div>{/if}
            </dl>
          </section>

          <section class="card mt" data-testid="lines-card">
            <h2 class="card-h">Pozycje{#if inv.kind === "correction"}<span class="footnote sec" style="font-weight:400">stan po korekcie</span>{/if}</h2>
            <div style="overflow-x:auto">
              <table class="lines" data-testid="lines">
                <thead><tr><th>Nazwa produktu</th><th class="num">Ilość</th><th>J.m.</th><th class="num">Cena netto</th><th class="num">Wartość netto</th><th class="num">VAT</th>{#if hasLumpSum}<th class="num">Ryczałt</th>{/if}<th class="num">Kwota VAT</th><th class="num">Wartość brutto</th></tr></thead>
                <tbody>
                  {#each inv.lines as l}
                    <tr>
                      <td>{l.name || "Bez nazwy"}</td>
                      <td class="num">{l.quantity.replace(".", ",")}</td>
                      <td>{l.unit}</td>
                      <td class="num">{l.unitNetPrice.replace(".", ",")} {cur === "PLN" ? "zł" : cur}</td>
                      <td class="num">{money(l.netMinor)}</td>
                      <td class="num">{rateText(l.vatRate)}</td>
                      {#if hasLumpSum}<td class="num" data-testid="line-lump-sum-rate">{l.lumpSumRate ? `${l.lumpSumRate.replace(".", ",")}%` : ""}</td>{/if}
                      <td class="num">{l.vatRate.startsWith("np") ? "Nie podlega" : money(l.vatMinor)}</td>
                      <td class="num">{money(l.grossMinor)}</td>
                    </tr>
                  {/each}
                </tbody>
                <tfoot>
                  <tr data-testid="lines-total"><td colspan="4"><b>Razem</b></td><td class="num">{money(linesTotal.netMinor)}</td><td></td>{#if hasLumpSum}<td></td>{/if}<td class="num">{outsideVat ? "Nie podlega" : money(linesTotal.vatMinor)}</td><td class="num">{money(linesTotal.grossMinor)}</td></tr>
                </tfoot>
              </table>
            </div>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>{inv.kind === "correction" ? "Suma brutto (różnica)" : "Suma brutto"}</dt><dd class="num headline" data-testid="invoice-gross">{money(inv.totals?.grossMinor)}</dd></div>
            </dl>
          </section>
        </div>

        <div>
          <section class="card" style="margin-top:0" data-testid="summary-card">
            <h2 class="card-h">Podsumowanie</h2>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>Razem do zapłaty</dt><dd class="num" data-testid="summary-due">{money(inv.settlement?.amountDueMinor ?? inv.totals?.grossMinor)}</dd></div>
              {#if inv.settlement}<div><dt>Zapłacono</dt><dd class="num" data-testid="summary-paid">{money(inv.settlement.paidMinor)}</dd></div>{/if}
              {#if inv.amountInWords}<div><dt>Słownie</dt><dd data-testid="invoice-amount-words">{inv.amountInWords}</dd></div>{/if}
              {#if inv.settlement}<div><dt>Pozostało do zapłaty</dt><dd class="num" data-testid="summary-remaining"><b>{money(remaining)}</b></dd></div>{/if}
              {#if inv.lumpSumTaxMinor != null && (!period || incomeReady)}
                <div><dt>Ryczałt (szacunek)</dt><dd data-testid="summary-lump-sum"><span class="num">{pln(inv.lumpSumTaxMinor)}</span>
                  {#if correctedPeriod}<div class="footnote sec">Szacunek przed korektami.</div>{/if}
                  {#if legacyUsd}<div class="footnote sec">Według dotychczasowych zasad, po kursie dokumentu. Przychód do PIT niepotwierdzony.</div>{/if}
                </dd></div>
              {/if}
            </dl>
          </section>

          {#if inv.fx || period}
            <section class="card mt" data-testid="fx-card">
              <h2 class="card-h">Przeliczenie {cur} na PLN</h2>
              <dl class="desc" style="border:0;border-radius:0">
                {#if period}<div><dt>Metoda dla dokumentu</dt><dd data-testid="invoice-vat-method">{period.vatMethod === "income" ? "Według PIT (art. 31a ust. 2a)" : "NBP (art. 31a ust. 1 i 2)"}</dd></div>{/if}
                {#if inv.fx}<div><dt>Kurs dokumentu</dt><dd class="num" data-testid="invoice-fx">{fxRateText(inv.fx.rate)} PLN · tabela NBP {inv.fx.tableNo} z {plDate(inv.fx.date)}</dd></div>{/if}
                {#if inv.pln}<div><dt>Netto po kursie dokumentu</dt><dd class="num" data-testid="invoice-net-pln">{pln(inv.pln.netMinor)}</dd></div>{/if}
                {#if period}
                  <div><dt>Metoda PIT</dt><dd data-testid="invoice-income-method">{period.incomeMethod === "accrual" ? "Memoriałowa" : period.incomeMethod === "cash" ? "Kasowa" : "Nieustalona"}</dd></div>
                  {#if income?.date && !incomeReview}<div><dt>Data przychodu</dt><dd class="num" data-testid="income-date">{plDate(income.date)}</dd></div>{/if}
                  {#if incomeReady}
                    <div><dt>Kurs przychodu</dt><dd class="num" data-testid="income-fx">{fxRateText(income.fx.rate)} PLN · tabela NBP {income.fx.tableNo} z {plDate(income.fx.date)}</dd></div>
                    <div><dt>Przychód do PIT</dt><dd class="num" data-testid="invoice-pit-pln">{pln(income.netPlnMinor)}</dd></div>
                  {:else if incomeReview}
                    <div><dt>Przychód do PIT</dt><dd data-testid="income-review">Do weryfikacji. Sprawdź datę i kurs przychodu z księgowością. Nie wyliczono ryczałtu.</dd></div>
                  {:else if incomePending}
                    <div><dt>Przychód do PIT</dt><dd data-testid="income-pending">Czeka na kurs NBP. Do tego czasu nie wyliczymy przychodu w PLN ani ryczałtu.</dd></div>
                  {:else if income?.status === "draft"}
                    <div><dt>Przychód do PIT</dt><dd data-testid="income-draft">Kurs sprawdzimy przy wystawieniu faktury.</dd></div>
                  {/if}
                  {#if correctedPeriod}<div><dt>Korekty</dt><dd data-testid="original-income-review">Przychód i ryczałt dotyczą faktury pierwotnej. Rozlicz korekty osobno.</dd></div>{/if}
                {:else if inv.kind === "correction" && cur === "USD"}
                  <div><dt>Przychód do PIT</dt><dd data-testid="correction-income-review">Rozlicz korektę osobno. Kwota według kursu dokumentu nie określa zmiany przychodu.</dd></div>
                {:else if legacyUsd}
                  <div><dt>Przychód do PIT</dt><dd data-testid="income-unconfirmed">Niepotwierdzony. Na fakturze nie określono okresu rozliczeniowego.</dd></div>
                {/if}
              </dl>
              {#if incomePending && !deleted}
                <div class="card-b">
                  <button class="btn secondary" disabled={busy} onclick={retryIncomeFx} data-testid="income-fx-retry">Pobierz kurs przychodu</button>
                  {#if incomeFxError}<p class="error" role="alert" data-testid="income-fx-error">{incomeFxError}</p>{/if}
                </div>
              {/if}
            </section>
          {/if}

          <section class="card mt" data-testid="payment-card">
            <h2 class="card-h">Płatności{#if inv.status !== "draft" && inv.settlement}<span class="num" style="font-weight:400">pozostało <b data-testid="remaining">{money(remaining)}</b></span>{/if}</h2>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>Sposób płatności</dt><dd>{PAY_TEXT[inv.paymentMethod] ?? inv.paymentMethod}</dd></div>
              {#if sellerInfo?.bankName}<div><dt>Nazwa banku</dt><dd data-testid="bank-name">{sellerInfo.bankName}</dd></div>{/if}
              {#if sellerInfo?.bankAccount}<div><dt>Nr konta</dt><dd class="num">{sellerInfo.bankAccount}</dd></div>{/if}
              {#if sellerInfo?.swift}<div><dt>SWIFT</dt><dd class="num" data-testid="bank-swift">{sellerInfo.swift}</dd></div>{/if}
              <div><dt>Waluta</dt><dd>{cur}</dd></div>
            </dl>
            {#if inv.status !== "draft" && inv.settlement}
              <div data-testid="payments">
                {#each inv.payments as p}
                  <div class="row">
                    <span class="grow num">{#if foreign}{money(p.settledMinor)} · {pln(p.amountMinor)}{:else}{money(p.amountMinor)}{/if}{#if p.occurredAt}<span class="footnote sec" style="display:block">{shortDate(p.occurredAt.slice(0, 10))}</span>{/if}</span>
                    {#if !deleted}<button class="textbtn" style="color:var(--bad)" disabled={busy} onclick={() => removePayment(p.id)}>Odłącz</button>{/if}
                  </div>
                {:else}
                  <div class="row sec">Brak płatności.</div>
                {/each}
              </div>
            {/if}
          </section>

          {#if ksef}
            <section class="card mt">
              <h2 class="card-h">KSeF</h2>
              <dl class="desc" style="border:0;border-radius:0" data-testid="ksef" aria-busy={!detailsReady && !error}>
                <div><dt>Status</dt><dd>KSeF {targetLabel} · {ksefStatus}</dd></div>
                {#if waitingForSeller}<div><dt>Oczekuje od</dt><dd class="num">{dateTimeText(ksef.job.sellerBlockedAt)}</dd></div>{/if}
                {#if confirmedManually}<div><dt>Wysyłka</dt><dd>Ręczna · potwierdzona UPO</dd></div>{/if}
                {#if inv.ksef?.sentAt}<div><dt>{confirmedManually ? "Wysłano ręcznie" : "Dodano do kolejki"}</dt><dd class="num" data-testid="ksef-sent">{dateTimeText(inv.ksef.sentAt)}</dd></div>{/if}
                {#if ksef.ksefNumber}<div><dt>Numer KSeF {targetLabel}</dt><dd class="footnote num">{ksef.ksefNumber}</dd></div>{/if}
                {#if ksef.statusDescription && kstate === "rejected"}<div><dt>Powód</dt><dd>{ksef.statusDescription}</dd></div>{/if}
                {#if ksef.upoAvailable}<div><dt>UPO</dt><dd><a class="link" href="/api/v1/invoicing/invoices/{id}/ksef/upo" download>Pobierz UPO ({targetLabel})</a></dd></div>{/if}
              </dl>
            </section>
          {/if}

          <section class="card mt" data-testid="other-card">
            <h2 class="card-h">Inne</h2>
            <dl class="desc" style="border:0;border-radius:0">
              <div><dt>Mechanizm podzielonej płatności</dt><dd data-testid="split-payment">{inv.splitPayment ? "Tak" : "Nie"}</dd></div>
              {#if showBuyerTax}
                <div><dt>Nabywca rozlicza VAT lub podobny podatek od pozycji np I</dt><dd data-testid="buyer-tax-answer">
                  {#if missingBuyerTax}Brak odpowiedzi.{#if kstate !== "not_sent" && !deleted} Sprawdź adnotację w zapisanym XML KSeF.{/if}
                  {:else}{inv.buyerAccountsForTax ? "Tak" : "Nie"}{/if}
                </dd></div>
              {/if}
              <div><dt>Rodzaj sprzedaży</dt><dd data-testid="sale-kind">{inv.saleKind === "goods" ? "Towar" : "Usługa"}</dd></div>
              {#if inv.language === "en"}<div><dt>Język</dt><dd>angielski</dd></div>{/if}
            </dl>
          </section>

          {#if sellerInfo?.signatoryName}
            <section class="card mt" data-testid="signatures-card">
              <h2 class="card-h">Podpisy</h2>
              <dl class="desc" style="border:0;border-radius:0">
                <div><dt>Sprzedawca</dt><dd data-testid="signatory">{sellerInfo.signatoryName}</dd></div>
              </dl>
            </section>
          {/if}

          {#if (inv.corrections ?? []).length}
            <section class="card mt">
              <h2 class="card-h">Korekty</h2>
              {#each inv.corrections as k}
                <button class="row" onclick={() => go(`invoices/${k.id}`)}><span class="grow">{k.number ?? "Szkic korekty"}</span><span class="badge b-gray">{k.status === "draft" ? "Szkic" : "Wystawiona"}</span></button>
              {/each}
            </section>
          {/if}

          <section class="card mt" data-testid="attachments-card">
            <h2 class="card-h">Załączniki</h2>
            <div
              class="card-b"
              role="region"
              aria-label="Upuść pliki, aby dodać załączniki"
              data-testid="attachments-drop"
              style={dragOver ? "outline:2px dashed var(--focus)" : ""}
              ondragover={(e) => {
                e.preventDefault();
                dragOver = true;
              }}
              ondragleave={() => (dragOver = false)}
              ondrop={(e) => {
                e.preventDefault();
                dragOver = false;
                if (!deleted) addFiles(e.dataTransfer?.files);
              }}
            >
              {#each inv.attachments ?? [] as a (a.id)}
                <div class="row" data-testid="attachment">
                  <a class="grow" href="/api/v1/invoicing/invoices/{id}/attachments/{a.id}" download>{a.fileName}</a>
                  <span class="footnote sec num">{size(a.size)}</span>
                  {#if !deleted}<button class="textbtn" style="color:var(--bad)" disabled={busy} onclick={() => removeAttachment(a)} data-testid="attachment-delete">Usuń</button>{/if}
                </div>
              {:else}
                <p class="footnote sec" style="margin:0 0 8px">{deleted ? "Brak załączników." : "Brak załączników. Przeciągnij pliki tutaj."}</p>
              {/each}
              {#if !deleted}
                <label class="btn secondary" style="display:inline-block;margin-top:8px">
                  Dodaj plik
                  <input type="file" accept={ATTACH_ACCEPT} multiple hidden disabled={busy} data-testid="attachment-input" onchange={(e) => addFiles(e.currentTarget.files)} />
                </label>
                <p class="footnote sec" style="margin:6px 0 0">PDF, JPEG, PNG lub WebP, do 20 MB.</p>
              {/if}
            </div>
          </section>

          {#if inv.status === "issued" && !imported && !deleted}
            <section class="card mt" data-testid="share-card">
              <h2 class="card-h">Link publiczny</h2>
              <div class="card-b">
                {#if shareUrl}
                  <p style="margin:0 0 6px">Skopiuj link teraz, nie będzie pokazany ponownie:</p>
                  <input readonly value={shareUrl} style="width:100%" data-testid="share-url" onfocus={(e) => e.currentTarget.select()} />
                {:else if inv.share?.active}
                  <p style="margin:0" data-testid="share-active">Link aktywny od {when(inv.share.createdAt)}.</p>
                {:else}
                  <p class="footnote sec" style="margin:0">Każdy z linkiem zobaczy fakturę bez logowania.</p>
                {/if}
                <div style="display:flex;gap:8px;margin-top:8px">
                  <button class="btn secondary" disabled={busy} onclick={makeShare} data-testid="share-enable">{inv.share?.active ? "Wygeneruj nowy" : "Utwórz link"}</button>
                  {#if inv.share?.active}<button class="btn secondary" disabled={busy} onclick={stopShare} data-testid="share-disable">Wyłącz</button>{/if}
                </div>
              </div>
            </section>
          {/if}

          {#if (inv.events ?? []).length}
            <section class="card mt" data-testid="activity-card">
              <h2 class="card-h">Aktywność</h2>
              <ul class="card-b" style="list-style:none;margin:0">
                {#each inv.events as ev}
                  <li data-testid="activity-event"><span class="num footnote sec">{when(ev.at)}</span> {EVENT_LABELS[ev.kind] ?? ev.kind}{ev.kind.startsWith("ksef_") ? ` (${targetLabel})` : ""} <span class="footnote sec">({SOURCE_LABELS[ev.source] ?? ev.source})</span></li>
                {/each}
              </ul>
            </section>
          {/if}
        </div>
      </div>
      {#if imported}<p class="group-f" data-testid="imported-note">Faktura wystawiona poza aplikacją i wczytana z pliku. Nie jest wysyłana do KSeF ani korygowana z aplikacji.</p>{/if}
      <p class="group-f">Faktura to należność, nie wpływ. Dodanie płatności tworzy wpływ. Powiązanie istniejącego wpływu nie liczy go drugi raz.</p>
    {/if}
  </div>
{/if}
