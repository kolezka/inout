export const environments = ["test", "demo", "prod"] as const;
export type Environment = typeof environments[number];

export function environment(value: unknown): Environment | null {
  return environments.find((env) => env === value) ?? null;
}

// Only unsent documents have no submission. Never infer the origin of evidence from the deployment or the invoice number.
export function statusEnvironment(state: string, invoice: unknown, submission: unknown) {
  return environment(state === "not_sent" ? invoice : submission);
}

export const envLabel = (env: Environment | null) => env?.toUpperCase() ?? "nieznane";
