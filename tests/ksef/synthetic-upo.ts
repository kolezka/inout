import { sha256Base64 } from "../../integrations/ksef/crypto.ts";
import { c14nText, signEnveloped } from "../../integrations/ksef/xades.ts";
import type { SelfSignedSeal } from "../../integrations/ksef/selfsigned.ts";

/** A short-lived test signer, never a trusted production certificate. No gateway or credentials. */
export function syntheticUpo(seal: SelfSignedSeal, invoice: { number: string; issueDate: string; nip: string; xml: string },
  options: { ksefNumber?: string; receiver?: string; duplicate?: boolean; hash?: string; now?: Date } = {}) {
  const { nip, issueDate, number, xml } = invoice;
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
  const submittedAt = options.now?.toISOString() ?? "2026-06-01T10:00:00+02:00";
  const acceptedAt = options.now?.toISOString() ?? "2026-06-01T10:01:00+02:00";
  const ksefNumber = options.ksefNumber ?? `${nip}-${submittedAt.slice(0, 10).replaceAll("-", "")}-${suffix}-AE`;
  const document = `<Dokument><NipSprzedawcy>${nip}</NipSprzedawcy><NumerKSeFDokumentu>${ksefNumber}</NumerKSeFDokumentu>` +
    `<NumerFaktury>${c14nText(number)}</NumerFaktury><DataWystawieniaFaktury>${issueDate}</DataWystawieniaFaktury>` +
    `<DataPrzeslaniaDokumentu>${submittedAt}</DataPrzeslaniaDokumentu>` +
    `<DataNadaniaNumeruKSeF>${acceptedAt}</DataNadaniaNumeruKSeF>` +
    `<SkrotDokumentu>${options.hash ?? sha256Base64(xml)}</SkrotDokumentu><TrybWysylki>Online</TrybWysylki></Dokument>`;
  const receipt = `<Potwierdzenie xmlns="http://upo.schematy.mf.gov.pl/KSeF/v4-3">` +
    `<NazwaPodmiotuPrzyjmujacego>${options.receiver ?? "Ministerstwo Finansów - środowisko testowe (TE)"}</NazwaPodmiotuPrzyjmujacego>` +
    `<NumerReferencyjnySesji>20260601-SO-39ADFE6000-9A9350A19A-7E</NumerReferencyjnySesji>` +
    `<Uwierzytelnienie><IdKontekstu><Nip>${nip}</Nip></IdKontekstu>` +
    `<SkrotDokumentuUwierzytelniajacego>${sha256Base64("test")}</SkrotDokumentuUwierzytelniajacego></Uwierzytelnienie>` +
    `<NazwaStrukturyLogicznej>Schemat_FA(3)_v1-0E.xsd</NazwaStrukturyLogicznej><KodFormularza>FA (3)</KodFormularza>` +
    document + (options.duplicate ? document : "") + `</Potwierdzenie>`;
  return { ksefNumber, upoXml: signEnveloped(receipt, seal) };
}
