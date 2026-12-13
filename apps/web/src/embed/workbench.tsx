import { createMemoryHistory } from "@tanstack/react-router";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "../index.css";

import { AppRoot } from "../AppRoot";
import { startAppServices } from "../appInit";
import { setAppearanceMode } from "../hooks/useTheme";
import { whenLocaleReady } from "../i18n/runtime";
import type { AppRouter } from "../router";
import {
  configureWorkbenchCustomization,
  workbenchHideCss,
  type WorkbenchCustomization,
} from "./customize";
import { configureExternalPreview } from "./externalPreview";
import { configureEmbedPreviewAddress, type WorkbenchPreviewAddress } from "./previewAddress";
import { modelCatalogsAtom, type WorkbenchModelCatalog } from "./modelCatalog";
import { setProviderAuthUISuppressed } from "./providerAuthGate";
import { createEmbedProviders, type WorkbenchProviders } from "./providers";
import { dispatchEmbedMessage, setEmbedDraft, startEmbedSession } from "./session";
import { appAtomRegistry } from "../rpc/atomRegistry";

let router: AppRouter | null = null;
let ready: Promise<void> | null = null;

export interface WorkbenchSession {
  readonly setTheme: (theme: "light" | "dark") => void;
  readonly navigate: (path: string) => void;
  readonly currentPath: () => string;
  readonly session: () => Promise<{ token: string } | null>;
  readonly setDraft: (text: string, options?: ProjectOptions) => Promise<void>;
  readonly dispatch: (
    text: string,
    options?: ProjectOptions & { readonly title?: string },
  ) => Promise<{ threadId: string }>;
  readonly providers: WorkbenchProviders;
  readonly unmount: () => void;
}

export interface ProjectOptions {
  readonly projectId?: string;
  readonly workspaceRoot?: string;
}

export async function renderWorkbench(
  element: HTMLElement,
  options: {
    readonly theme: "light" | "dark";
    readonly initialPath: string;
    readonly onNeedsPairing: () => Promise<string>;
    readonly onPairingError?: (error: Error) => void;
    readonly customize?: WorkbenchCustomization;
    readonly modelCatalogs?: ReadonlyArray<WorkbenchModelCatalog>;
    readonly openPreview?: (url: string) => boolean;
    readonly previewAddress?: WorkbenchPreviewAddress;
    readonly suppressProviderAuthUI?: boolean;
  },
): Promise<WorkbenchSession> {
  setAppearanceMode(options.theme);
  setProviderAuthUISuppressed(options.suppressProviderAuthUI === true);
  appAtomRegistry.set(modelCatalogsAtom, options.modelCatalogs ?? []);
  configureExternalPreview(options.openPreview);
  configureEmbedPreviewAddress(options.previewAddress);
  configureWorkbenchCustomization({ theme: options.theme, slots: options.customize?.slots ?? {} });
  if (document.getElementById("t3wb-hide-style") === null) {
    const style = document.createElement("style");
    style.id = "t3wb-hide-style";
    style.textContent = workbenchHideCss();
    document.head.append(style);
  }
  if (router === null) {
    router = startAppServices(createMemoryHistory({ initialEntries: [options.initialPath] }));
    ready = router.load().then(whenLocaleReady);
  } else {
    router.history.replace(options.initialPath);
  }
  const activeRouter = router;
  await ready;
  const embedSession = startEmbedSession(options.onNeedsPairing, options.onPairingError);
  const root = ReactDOM.createRoot(element);
  root.render(
    <React.StrictMode>
      <AppRoot router={activeRouter} />
    </React.StrictMode>,
  );
  return {
    setTheme: (theme) => {
      setAppearanceMode(theme);
      configureWorkbenchCustomization({ theme });
    },
    navigate: (path) => {
      activeRouter.history.push(path);
    },
    currentPath: () => activeRouter.state.location.href,
    session: async () => {
      await embedSession.ready;
      const token = embedSession.token();
      return token === null ? null : { token };
    },
    setDraft: (text, projectOptions) =>
      setEmbedDraft(activeRouter, embedSession, text, projectOptions),
    dispatch: (text, dispatchOptions) =>
      dispatchEmbedMessage(activeRouter, embedSession, text, dispatchOptions),
    providers: createEmbedProviders(embedSession),
    unmount: () => {
      embedSession.stop();
      configureWorkbenchCustomization({ slots: {} });
      root.unmount();
    },
  };
}
