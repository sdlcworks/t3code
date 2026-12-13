export interface WorkbenchPreviewAddress {
  readonly template?: string;
  readonly resolve?: (port: number) => Promise<string> | string;
  readonly admit?: (url: string) => Promise<void>;
  readonly match?: (url: string) => number | null;
}

export interface EmbedPreviewPortRequest {
  readonly port: number;
  readonly path?: string;
  readonly force?: boolean;
}

let config: WorkbenchPreviewAddress | null = null;
const resolvedPortsByOrigin = new Map<string, number>();

export function configureEmbedPreviewAddress(options: WorkbenchPreviewAddress | undefined): void {
  config =
    options && (options.resolve !== undefined || options.template !== undefined) ? options : null;
  resolvedPortsByOrigin.clear();
}

export function embedPreviewAddressConfigured(): boolean {
  return config !== null;
}

export async function resolveEmbedPreviewAddress(port: number): Promise<string> {
  const current = config;
  if (current?.resolve !== undefined) {
    const address = await current.resolve(port);
    try {
      resolvedPortsByOrigin.set(new URL(address).origin, port);
    } catch {}
    return address;
  }
  if (current?.template !== undefined) return current.template.replaceAll("{port}", String(port));
  throw new Error("No preview address mapper is configured.");
}

export function embedPreviewAdmissionConfigured(): boolean {
  return config?.admit !== undefined;
}

export async function admitEmbedPreview(url: string): Promise<void> {
  await config?.admit?.(url);
}

const escapeRegExp = (raw: string): string => raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const urlPath = (url: URL): string => `${url.pathname}${url.search}${url.hash}`;

const validPort = (port: number): boolean => Number.isInteger(port) && port > 0 && port < 65536;

const matchTemplate = (template: string, url: string): number | null => {
  const pattern = template.split("{port}").map(escapeRegExp).join("(\\d{1,5})");
  const matched = new RegExp(`^${pattern}`, "i").exec(url);
  if (matched === null) return null;
  const rest = url.slice(matched[0].length);
  if (rest !== "" && !/^[/?#:]/.test(rest)) return null;
  const port = Number.parseInt(matched[1] ?? "", 10);
  return validPort(port) ? port : null;
};

/** The port a URL of this machine's preview origin set addresses; null for foreign URLs. */
export function matchEmbedPreviewAddress(url: string): EmbedPreviewPortRequest | null {
  const current = config;
  if (current === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const matched = current.match?.(url);
  if (matched != null && validPort(matched)) {
    return { port: matched, path: urlPath(parsed) };
  }
  const resolved = resolvedPortsByOrigin.get(parsed.origin);
  if (resolved !== undefined) return { port: resolved, path: urlPath(parsed) };
  if (current.template !== undefined) {
    const port = matchTemplate(current.template, url);
    if (port !== null) return { port, path: urlPath(parsed) };
  }
  return null;
}

let pendingPortRequest: EmbedPreviewPortRequest | null = null;
const portRequestListeners = new Set<(request: EmbedPreviewPortRequest) => void>();

export function requestEmbedPreviewPort(request: EmbedPreviewPortRequest): void {
  if (portRequestListeners.size === 0) {
    pendingPortRequest = request;
    return;
  }
  for (const listener of portRequestListeners) listener(request);
}

export function subscribeEmbedPreviewPortRequests(
  listener: (request: EmbedPreviewPortRequest) => void,
): () => void {
  portRequestListeners.add(listener);
  if (pendingPortRequest !== null) {
    const request = pendingPortRequest;
    pendingPortRequest = null;
    listener(request);
  }
  return () => {
    portRequestListeners.delete(listener);
  };
}
