export interface WorkbenchPreviewAddress {
  readonly template?: string;
  readonly resolve?: (port: number) => Promise<string> | string;
  readonly admit?: (url: string) => Promise<void>;
}

let config: WorkbenchPreviewAddress | null = null;

export function configureEmbedPreviewAddress(options: WorkbenchPreviewAddress | undefined): void {
  config =
    options && (options.resolve !== undefined || options.template !== undefined) ? options : null;
}

export function embedPreviewAddressConfigured(): boolean {
  return config !== null;
}

export async function resolveEmbedPreviewAddress(port: number): Promise<string> {
  const current = config;
  if (current?.resolve !== undefined) return await current.resolve(port);
  if (current?.template !== undefined) return current.template.replaceAll("{port}", String(port));
  throw new Error("No preview address mapper is configured.");
}

export function embedPreviewAdmissionConfigured(): boolean {
  return config?.admit !== undefined;
}

export async function admitEmbedPreview(url: string): Promise<void> {
  await config?.admit?.(url);
}

let pendingPortRequest: number | null = null;
const portRequestListeners = new Set<(port: number) => void>();

export function requestEmbedPreviewPort(port: number): void {
  if (portRequestListeners.size === 0) {
    pendingPortRequest = port;
    return;
  }
  for (const listener of portRequestListeners) listener(port);
}

export function subscribeEmbedPreviewPortRequests(listener: (port: number) => void): () => void {
  portRequestListeners.add(listener);
  if (pendingPortRequest !== null) {
    const port = pendingPortRequest;
    pendingPortRequest = null;
    listener(port);
  }
  return () => {
    portRequestListeners.delete(listener);
  };
}
