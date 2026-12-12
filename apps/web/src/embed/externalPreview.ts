let opener: ((url: string) => boolean) | null = null;

export function configureExternalPreview(open: ((url: string) => boolean) | undefined): void {
  opener = open ?? null;
}

export function openExternalPreview(url: string): boolean {
  return opener?.(url) ?? false;
}
