import type { Db } from "./db.ts";
import type { InsightsProvider } from "../../../integrations/ai/provider.ts";

export interface AppConfig {
  publicOrigin: string;
  /** Extra origins accepted for cookie writes, e.g. a dev server. */
  extraOrigins?: string[];
  sessionTtlHours: number;
  trustProxy: boolean;
  staticDir?: string;
  ai?: { provider: InsightsProvider; monthlyLimit: number; timeoutMs: number } | null;
  ksefEnvironment: "test" | "demo" | "prod";
  now?: () => Date;
}

export interface Deps {
  db: Db;
  config: AppConfig;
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
