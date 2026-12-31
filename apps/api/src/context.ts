import type { Db } from "./db.ts";
import type { InsightsProvider } from "../../../integrations/ai/provider.ts";
import type { PdfRenderer } from "./modules/invoices/pdf.ts";
import type { FxLookup } from "./modules/invoices/nbp.ts";
import type { EnableBankingApi } from "./modules/bank/enable-banking.ts";

export interface AppConfig {
  publicOrigin: string;
  /** Extra origins accepted for cookie writes, e.g. a dev server. */
  extraOrigins?: string[];
  sessionTtlHours: number;
  trustProxy: boolean;
  staticDir?: string;
  ai?: { provider: InsightsProvider; monthlyLimit: number; timeoutMs: number } | null;
  ksefEnvironment: "test" | "demo" | "prod";
  /** Trusted MF UPO signing certificate fingerprint for ksefEnvironment, not the taxpayer seal. */
  ksefUpoSignerSha256?: string;
  allowKsefProduction?: boolean;
  /** iCloud share link of the InOut shortcut, shown in Settings. */
  iosShortcutUrl?: string | null;
  /** Where the server-configured AI connects, for display only. The key never leaves config. */
  aiServer?: { baseUrl: string; model: string } | null;
  /** AES key from INOUT_SECRET_KEY. Without it the owner cannot store an AI key in the database. */
  secretKey?: Buffer | null;
  now?: () => Date;
}

export interface Deps {
  db: Db;
  config: AppConfig;
  /** HTML to PDF. Absent means PDF downloads answer 503. */
  pdf?: PdfRenderer;
  /** NBP rate lookup for foreign-currency invoices. Absent means the owner types the rate. */
  fx?: FxLookup;
  /** Builds the provider for an AI connection set in Settings. Tests swap it for a fake. */
  aiFactory?: (o: { baseUrl: string; apiKey: string; model: string }) => InsightsProvider;
  /** Text layer of a PDF for received-invoice extraction. Defaults to poppler's pdftotext. */
  pdfText?: (bytes: Uint8Array) => Promise<string>;
  /** Enable Banking client. Absent means bank sync is not configured. */
  bankApi?: EnableBankingApi;
}

export interface SessionInfo {
  id: string;
}

export interface DeviceInfo {
  deviceId: string;
  credentialId: string;
}

export interface AgentInfo {
  tokenId: string;
}

export type Env = {
  Variables: {
    session: SessionInfo;
    device: DeviceInfo;
    agent: AgentInfo;
    deps: Deps;
  };
};
