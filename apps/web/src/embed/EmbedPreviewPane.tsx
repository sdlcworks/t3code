import type { EnvironmentId } from "@t3tools/contracts";
import { ChevronDown, ExternalLink, Globe2, Monitor, Smartphone, Tablet } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useDiscoveredPortsState } from "~/portDiscoveryState";
import { openExternalPreview } from "./externalPreview";
import {
  admitEmbedPreview,
  embedPreviewAdmissionConfigured,
  resolveEmbedPreviewAddress,
  subscribeEmbedPreviewPortRequests,
} from "./previewAddress";

type Admission = "pending" | "ready" | "blocked";

interface ResolvedAddress {
  readonly port: number;
  readonly origin: string;
  readonly admission: Admission;
}

const WIDTH_PRESETS = [
  { id: "desktop", label: "Desktop width", icon: Monitor, width: null },
  { id: "tablet", label: "Tablet width", icon: Tablet, width: 768 },
  { id: "phone", label: "Phone width", icon: Smartphone, width: 390 },
] as const;

type WidthPresetId = (typeof WIDTH_PRESETS)[number]["id"];

function normalizePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function openOutside(url: string): void {
  if (openExternalPreview(url)) return;
  window.open(url, "_blank", "noopener");
}

export function EmbedPreviewPane(props: { readonly environmentId: EnvironmentId }) {
  const servers = useDiscoveredPortsState(props.environmentId).servers;
  const [port, setPort] = useState<number | null>(null);
  const [address, setAddress] = useState<ResolvedAddress | null>(null);
  const [path, setPath] = useState("/");
  const [pathDraft, setPathDraft] = useState("/");
  const [preset, setPreset] = useState<WidthPresetId>("desktop");
  const [frameNonce, setFrameNonce] = useState(0);
  const [admitNonce, setAdmitNonce] = useState(0);
  const [forcedPort, setForcedPort] = useState<number | null>(null);
  const [resolveFailed, setResolveFailed] = useState(false);
  const portDraftRef = useRef<HTMLInputElement | null>(null);

  const listening = port !== null && servers.some((server) => server.port === port);

  useEffect(() => {
    if (port === null && servers.length > 0) setPort(servers[0]?.port ?? null);
  }, [port, servers]);

  useEffect(
    () =>
      subscribeEmbedPreviewPortRequests((request) => {
        const nextPath = normalizePath(request.path ?? "/");
        setPort(request.port);
        setPath(nextPath);
        setPathDraft(nextPath);
        setForcedPort(request.force === true ? request.port : null);
        setFrameNonce((nonce) => nonce + 1);
      }),
    [],
  );

  useEffect(() => {
    if (port === null) return;
    let stale = false;
    setResolveFailed(false);
    setAddress(null);
    void (async () => {
      let origin: string;
      try {
        origin = new URL(await resolveEmbedPreviewAddress(port)).origin;
      } catch {
        if (!stale) setResolveFailed(true);
        return;
      }
      if (stale) return;
      if (!embedPreviewAdmissionConfigured()) {
        setAddress({ port, origin, admission: "ready" });
        return;
      }
      setAddress({ port, origin, admission: "pending" });
      try {
        await admitEmbedPreview(origin);
        if (!stale) setAddress({ port, origin, admission: "ready" });
      } catch {
        if (!stale) setAddress({ port, origin, admission: "blocked" });
      }
    })();
    return () => {
      stale = true;
    };
  }, [port, admitNonce]);

  const selectPort = (next: number) => {
    if (next === port) return;
    setPort(next);
    setPath("/");
    setPathDraft("/");
    setForcedPort(null);
  };

  const applyPath = (event?: FormEvent) => {
    event?.preventDefault();
    const next = normalizePath(pathDraft);
    setPathDraft(next);
    if (next === path) setFrameNonce((nonce) => nonce + 1);
    else setPath(next);
  };

  const currentUrl = address === null ? null : address.origin + path;
  const widthPreset = WIDTH_PRESETS.find((entry) => entry.id === preset) ?? WIDTH_PRESETS[0];
  const frameReady =
    address !== null && address.admission === "ready" && (listening || forcedPort === address.port);

  const submitManualPort = (event: FormEvent) => {
    event.preventDefault();
    const value = Number.parseInt(portDraftRef.current?.value ?? "", 10);
    if (!Number.isInteger(value) || value <= 0 || value > 65535) return;
    selectPort(value);
    setForcedPort(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2"
        data-surface-subheader
      >
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                className="gap-1 px-1.5 font-normal"
                aria-label="Choose a server port"
                disabled={servers.length === 0}
              />
            }
          >
            <Globe2 className="size-3.5" />
            <span className="text-xs tabular-nums">{port ?? "Port"}</span>
            <ChevronDown className="size-3" />
          </MenuTrigger>
          <MenuPopup align="start" side="bottom" sideOffset={6} className="max-w-72">
            {servers.map((server) => (
              <MenuItem
                key={`${server.pid}:${server.port}`}
                onClick={() => selectPort(server.port)}
                className={cn(server.port === port && "bg-accent/60")}
              >
                <span className="tabular-nums">localhost:{server.port}</span>
                {server.processName ? (
                  <span className="min-w-0 truncate text-muted-foreground text-xs">
                    {server.processName}
                  </span>
                ) : null}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Reload preview"
                disabled={!frameReady}
                onClick={() => setFrameNonce((nonce) => nonce + 1)}
                type="button"
              />
            }
          >
            <RefreshIcon refreshing={false} />
          </TooltipTrigger>
          <TooltipPopup>Reload</TooltipPopup>
        </Tooltip>
        <form onSubmit={applyPath} className="flex h-7 min-w-0 flex-1 items-center">
          <InputGroup variant="ghost" className="h-7 flex-1">
            <InputGroupAddon align="inline-start" className="max-w-[45%]">
              <span className="truncate text-muted-foreground text-xs">
                {address === null ? (port === null ? "" : "…") : new URL(address.origin).host}
              </span>
            </InputGroupAddon>
            <InputGroupInput
              value={pathDraft}
              onChange={(event) => setPathDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setPathDraft(path);
                  event.currentTarget.blur();
                }
              }}
              placeholder="/"
              aria-label="Preview path"
              spellCheck={false}
              disabled={address === null}
              size="sm"
            />
          </InputGroup>
        </form>
        <div className="flex items-center gap-0.5" role="group" aria-label="Preview width">
          {WIDTH_PRESETS.map((entry) => {
            const Icon = entry.icon;
            return (
              <Tooltip key={entry.id}>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={entry.label}
                      aria-pressed={preset === entry.id}
                      className={cn(preset === entry.id && "bg-accent text-foreground")}
                      onClick={() => setPreset(entry.id)}
                      type="button"
                    />
                  }
                >
                  <Icon className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup>{entry.label}</TooltipPopup>
              </Tooltip>
            );
          })}
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Open in a new tab"
                disabled={currentUrl === null}
                onClick={() => {
                  if (currentUrl !== null) openOutside(currentUrl);
                }}
                type="button"
              />
            }
          >
            <ExternalLink className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup>Open in a new tab</TooltipPopup>
        </Tooltip>
      </div>
      <div className="relative flex min-h-0 flex-1 justify-center overflow-auto bg-muted/30">
        {frameReady && currentUrl !== null ? (
          <div
            className={cn(
              "flex h-full min-h-0 flex-col",
              widthPreset.width === null
                ? "w-full"
                : "w-full border-border/60 border-x bg-background",
            )}
            style={widthPreset.width === null ? undefined : { maxWidth: widthPreset.width }}
          >
            <iframe
              key={`${currentUrl}#${frameNonce}`}
              src={currentUrl}
              title={`Preview of port ${port ?? ""}`}
              className="h-full w-full flex-1 border-0 bg-white"
              allow="clipboard-read; clipboard-write; fullscreen; geolocation; camera; microphone"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-popups-to-escape-sandbox"
            />
          </div>
        ) : (
          <div className="flex w-full max-w-sm flex-col items-center justify-center gap-3 px-6 text-center">
            {port === null ? (
              <>
                <Globe2 className="size-5 text-muted-foreground" />
                <p className="font-medium text-foreground text-sm">No dev server yet</p>
                <p className="text-muted-foreground text-xs">
                  Start a server in this thread and it appears here, or watch a port.
                </p>
                <form onSubmit={submitManualPort} className="flex items-center gap-1.5">
                  <InputGroup className="h-7 w-28">
                    <InputGroupInput
                      ref={portDraftRef}
                      inputMode="numeric"
                      placeholder="Port"
                      aria-label="Port to watch"
                      size="sm"
                    />
                  </InputGroup>
                  <Button type="submit" size="xs" variant="outline" aria-label="Watch port">
                    Watch
                  </Button>
                </form>
              </>
            ) : resolveFailed ? (
              <>
                <p className="font-medium text-foreground text-sm">
                  This port has no preview address
                </p>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setAdmitNonce((nonce) => nonce + 1)}
                >
                  Try again
                </Button>
              </>
            ) : address === null || address.admission === "pending" ? (
              <>
                <Spinner className="size-4" />
                <p className="text-muted-foreground text-xs">Preparing the preview…</p>
              </>
            ) : address.admission === "blocked" ? (
              <>
                <p className="font-medium text-foreground text-sm">The preview needs unlocking</p>
                <p className="text-muted-foreground text-xs">
                  Open it once in a new tab to unlock it here.
                </p>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      if (currentUrl !== null) openOutside(currentUrl);
                    }}
                  >
                    Open in a new tab
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setAdmitNonce((nonce) => nonce + 1)}
                  >
                    Try again
                  </Button>
                </div>
              </>
            ) : (
              <>
                <Spinner className="size-4" />
                <p className="font-medium text-foreground text-sm">
                  Waiting for your server on port {port}…
                </p>
                <p className="text-muted-foreground text-xs">
                  The preview loads as soon as something listens there.
                </p>
                <Button size="xs" variant="ghost" onClick={() => setForcedPort(port)}>
                  Load anyway
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default EmbedPreviewPane;
