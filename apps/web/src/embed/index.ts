import {
  configureEmbedConnection,
  installEmbedFetchAuthorization,
  readEmbedConnection,
} from "./connection";
import type { WorkbenchCustomization } from "./customize";
import type { WorkbenchModelCatalog } from "./modelCatalog";
import type { WorkbenchPreviewAddress } from "./previewAddress";
import type { WorkbenchProviders } from "./providers";
import { attachEmbedRoots } from "./documentRoot";

export {
  WORKBENCH_REGION_IDS,
  WORKBENCH_SLOT_IDS,
  type WorkbenchCustomization,
  type WorkbenchRegionId,
  type WorkbenchSlotContext,
  type WorkbenchSlotId,
  type WorkbenchSlotRenderer,
} from "./customize";
export type {
  WorkbenchCatalogGroup,
  WorkbenchCatalogModel,
  WorkbenchCostTier,
  WorkbenchModelCatalog,
} from "./modelCatalog";
export type { WorkbenchPreviewAddress } from "./previewAddress";
export type {
  WorkbenchProviderAuthInteraction,
  WorkbenchProviderAuthPhase,
  WorkbenchProviderAuthResponse,
  WorkbenchProviderAuthView,
  WorkbenchProviders,
  WorkbenchProviderSummary,
} from "./providers";

export type WorkbenchTheme = "light" | "dark";

export interface WorkbenchOptions {
  readonly serverUrl: string;
  readonly theme?: WorkbenchTheme;
  readonly initialPath?: string;
  /** Asked for a one-time pairing code whenever the workbench holds no accepted session. */
  readonly onNeedsPairing: () => Promise<string>;
  /** Called with a named WorkbenchPairingError when a code is refused; the next code is asked for after a backoff. */
  readonly onPairingError?: (error: Error) => void;
  readonly customize?: WorkbenchCustomization;
  readonly modelCatalogs?: ReadonlyArray<WorkbenchModelCatalog>;
  /** Opens a preview page outside the workbench; returns false to leave it to the workbench. */
  readonly openPreview?: (url: string) => boolean;
  /** Maps a local dev-server port to a public preview address; enables the in-chrome preview pane. */
  readonly previewAddress?: WorkbenchPreviewAddress;
  /** The embedder renders its own provider sign-in; T3's auth sections show a managed note. */
  readonly suppressProviderAuthUI?: boolean;
}

export interface WorkbenchProjectOptions {
  readonly projectId?: string;
  readonly workspaceRoot?: string;
}

export interface WorkbenchHandle {
  readonly setTheme: (theme: WorkbenchTheme) => void;
  readonly navigate: (path: string) => void;
  readonly currentPath: () => string;
  readonly session: () => Promise<{ token: string } | null>;
  readonly setDraft: (text: string, options?: WorkbenchProjectOptions) => Promise<void>;
  readonly dispatch: (
    text: string,
    options?: WorkbenchProjectOptions & { readonly title?: string },
  ) => Promise<{ threadId: string }>;
  readonly providers: WorkbenchProviders;
  readonly unmount: () => void;
}

export const WORKBENCH_ROOT_CLASS = "t3wb";

type Workbench = typeof import("./workbench");

interface Roots {
  readonly root: HTMLElement;
  readonly app: HTMLElement;
  readonly overlay: HTMLElement;
}

let workbench: Promise<Workbench> | null = null;
let roots: Roots | null = null;
let mounted: HTMLElement | null = null;

const OVERLAY_OWN_CLASSES = [WORKBENCH_ROOT_CLASS, "t3wb-overlay"];

function mirrorRootOntoOverlay(root: HTMLElement, overlay: HTMLElement): void {
  const sync = () => {
    overlay.className = root.className.replace(/(^|\s)t3wb-main(?=\s|$)/g, " ").trim();
    overlay.classList.add(...OVERLAY_OWN_CLASSES);
    for (const attribute of [...overlay.attributes]) {
      if (attribute.name !== "class" && !root.hasAttribute(attribute.name)) {
        overlay.removeAttribute(attribute.name);
      }
    }
    for (const attribute of [...root.attributes]) {
      if (attribute.name !== "class") overlay.setAttribute(attribute.name, attribute.value);
    }
  };
  new MutationObserver(sync).observe(root, { attributes: true });
  sync();
}

function createRoots(): Roots {
  const root = document.createElement("div");
  root.className = `${WORKBENCH_ROOT_CLASS} t3wb-main`;
  const app = document.createElement("div");
  app.className = "t3wb-app";
  root.append(app);
  const overlay = document.createElement("div");
  mirrorRootOntoOverlay(root, overlay);
  new ResizeObserver(() => {
    app.style.setProperty("--t3wb-vh", `${root.clientHeight / 100}px`);
    app.style.setProperty("--t3wb-vw", `${root.clientWidth / 100}px`);
  }).observe(root);
  attachEmbedRoots(root, overlay);
  return { root, app, overlay };
}

// One T3 runtime per page: app services and the primary environment live for the page's life.
export async function mountWorkbench(
  element: HTMLElement,
  options: WorkbenchOptions,
): Promise<WorkbenchHandle> {
  if (mounted !== null) {
    throw new Error("The T3 workbench is already mounted on this page.");
  }
  const existing = readEmbedConnection();
  if (existing === null) {
    configureEmbedConnection(options.serverUrl);
  } else if (new URL(options.serverUrl).origin !== existing.origin) {
    throw new Error("The T3 workbench cannot switch servers within one page.");
  }
  installEmbedFetchAuthorization();
  mounted = element;
  roots ??= createRoots();
  const { root, app, overlay } = roots;
  const hidden = options.customize?.hide ?? [];
  if (hidden.length > 0) root.setAttribute("data-t3wb-hide", hidden.join(" "));
  else root.removeAttribute("data-t3wb-hide");
  element.append(root);
  document.body.append(overlay);
  workbench ??= import("./workbench");
  const module = await workbench;
  const session = await module.renderWorkbench(app, {
    theme: options.theme ?? "dark",
    initialPath: options.initialPath ?? "/",
    onNeedsPairing: options.onNeedsPairing,
    ...(options.onPairingError ? { onPairingError: options.onPairingError } : {}),
    ...(options.customize ? { customize: options.customize } : {}),
    ...(options.modelCatalogs ? { modelCatalogs: options.modelCatalogs } : {}),
    ...(options.openPreview ? { openPreview: options.openPreview } : {}),
    ...(options.previewAddress ? { previewAddress: options.previewAddress } : {}),
    ...(options.suppressProviderAuthUI === undefined
      ? {}
      : { suppressProviderAuthUI: options.suppressProviderAuthUI }),
  });
  return {
    setTheme: session.setTheme,
    navigate: session.navigate,
    currentPath: session.currentPath,
    session: session.session,
    setDraft: session.setDraft,
    dispatch: session.dispatch,
    providers: session.providers,
    unmount: () => {
      session.unmount();
      root.remove();
      overlay.remove();
      mounted = null;
    },
  };
}
