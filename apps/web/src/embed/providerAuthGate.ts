let suppressed = false;

export function setProviderAuthUISuppressed(value: boolean): void {
  suppressed = value;
}

export function providerAuthUISuppressed(): boolean {
  return suppressed;
}
