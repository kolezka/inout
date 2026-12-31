import { isDeepStrictEqual } from "node:util";
import type { AppConfig } from "../../context.ts";
import type { Db } from "../../db.ts";
import type { PartySnapshot } from "./document.ts";
import { fail } from "../../../../../packages/contracts/src/index.ts";

export type KsefScope = Pick<AppConfig, "ksefEnvironment" | "allowKsefProduction">;

export function requireEnvironment(scope: KsefScope, environment: string) {
  if (environment !== scope.ksefEnvironment || (environment === "prod" && !scope.allowKsefProduction))
    throw fail("forbidden", "This KSeF environment is not enabled in this deployment", 403);
}

export function sellerSnap(s: any): PartySnapshot {
  return { name: s.name, nip: s.nip, addressLine1: s.address_line1, addressLine2: s.address_line2, countryCode: s.country_code, bankAccount: s.bank_account, email: s.email, vatStatus: s.vat_status, exemptionBasis: s.exemption_basis, ...(s.logo ? { logo: s.logo } : {}),
    ...(s.bank_name ? { bankName: s.bank_name } : {}), ...(s.swift ? { swift: s.swift } : {}), ...(s.signatory_name ? { signatoryName: s.signatory_name } : {}) };
}

/** Only for a new send. Reconciliation and UPO retrieval must continue after profile changes. */
export async function confirmedSnapshot(tx: Db, snapshot: PartySnapshot): Promise<boolean> {
  const [seller] = await tx`select * from seller_profile where id = 1 for share`;
  return !!seller?.confirmed_at && isDeepStrictEqual(sellerSnap(seller), snapshot);
}

export async function requireDeliverySeller(tx: Db, inv: { environment: string; seller_snapshot: PartySnapshot }) {
  if (inv.environment === "prod" && !(await confirmedSnapshot(tx, inv.seller_snapshot)))
    throw fail("forbidden", "The invoice seller must match the current owner-confirmed profile", 403);
}
