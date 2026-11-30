import type { Db } from "./db.ts";
import type { InsightsProvider } from "../../../integrations/ai/provider.ts";
import type { PdfRenderer } from "./modules/invoices/pdf.ts";
import type { FxLookup } from "./modules/invoices/nbp.ts";

export interface AppConfig {
  publicOrigin: string;
  /** Extra origins accepted for cookie writes, e.g. a dev server. */
  extraOrigins?: string[];
  sessionTtlHours: number;
  trustProxy: boolean;
  staticDir?: string;
  ai?: { provider: InsightsProvider; monthlyLimit: number; timeoutMs: number } | null;
  ksefEnvironment: "test" | "demo" | "prod";
  /** iCloud share link of the InOut shortcut, shown in Settings. */
  iosShortcutUrl?: string | null;
  now?: () => Date;
}

export interface Deps {
  db: Db;
  config: AppConfig;
  /** HTML to PDF. Absent means PDF downloads answer 503. */
  pdf?: PdfRenderer;
  /** NBP rate lookup for foreign-currency invoices. Absent means the owner types the rate. */
  fx?: FxLookup;
}

export interface SessionInfo {
  id: string;
}

export interface DeviceInfo {
  deviceId: string;
  credentialId: string;
}

export type Env = {
  Variables: {
    session: SessionInfo;
    device: DeviceInfo;
    deps: Deps;
  };
};
