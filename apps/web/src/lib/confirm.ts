// In-app confirmation instead of window.confirm: App mounts the dialog and registers itself as the host.
export interface ConfirmRequest {
  title: string;
  body: string;
  ok: string;
  danger?: boolean;
}

type Host = (req: ConfirmRequest) => Promise<boolean>;
let host: Host | null = null;

export function setConfirmHost(h: Host | null) {
  host = h;
}

export function ask(req: ConfirmRequest): Promise<boolean> {
  if (!host) throw new Error("confirm host not mounted");
  return host(req);
}
