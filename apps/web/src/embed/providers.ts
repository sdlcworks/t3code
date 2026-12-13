import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ProviderInstanceId,
  type EnvironmentId,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ServerProvider,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import {
  canBridgeClaudeAuth,
  recordAuthDiag,
  startClaudeAuthBridge,
  type ClaudeAuthBridgeFlow,
} from "./claudeAuthBridge";
import { readEmbedConnection } from "./connection";
import type { EmbedSession } from "./session";

export type WorkbenchProviderAuthPhase =
  | "idle"
  | "starting"
  | "waiting"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WorkbenchProviderAuthInteraction =
  | {
      readonly type: "browser";
      readonly url: string;
      readonly acceptsCallback: boolean;
      readonly requiresConsent: boolean;
    }
  | { readonly type: "deviceCode"; readonly url: string; readonly code: string }
  | { readonly type: "code"; readonly prompt: string; readonly url?: string }
  | {
      readonly type: "credentials";
      readonly fields: ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly secret: boolean;
      }>;
    }
  | { readonly type: "terminal" };

export interface WorkbenchProviderAuthView {
  readonly phase: WorkbenchProviderAuthPhase;
  readonly flowId?: string;
  readonly interaction?: WorkbenchProviderAuthInteraction;
  readonly error?: string;
}

export type WorkbenchProviderAuthResponse =
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "browser"; readonly action: "accept" | "decline" }
  | { readonly type: "credentials"; readonly values: Readonly<Record<string, string>> };

export interface WorkbenchProviderSummary {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly status: "ready" | "warning" | "error" | "disabled";
  readonly email?: string;
  readonly canAuthenticate: boolean;
}

export interface WorkbenchProviders {
  readonly list: () => Promise<ReadonlyArray<WorkbenchProviderSummary>>;
  readonly refresh: () => Promise<void>;
  readonly subscribe: (
    instanceId: string,
    callback: (view: WorkbenchProviderAuthView) => void,
  ) => () => void;
  readonly start: (instanceId: string, options?: { readonly methodId?: string }) => Promise<void>;
  readonly respond: (
    instanceId: string,
    flowId: string,
    response: WorkbenchProviderAuthResponse,
  ) => Promise<void>;
  readonly complete: (instanceId: string, flowId: string, callbackUrl: string) => Promise<void>;
  readonly cancel: (instanceId: string, flowId: string) => Promise<void>;
  readonly logout: (instanceId: string) => Promise<void>;
}

const PROVIDERS_WAIT_MS = 500;
const PROVIDERS_WAIT_ATTEMPTS = 60;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unwrap<A>(result: AtomCommandResult<A, unknown>, fallback: string): A {
  if (result._tag === "Success") return result.value;
  const failure = squashAtomCommandFailure(result);
  throw new Error(failure instanceof Error ? failure.message : fallback);
}

function serverCanAuthenticate(provider: ServerProvider): boolean {
  return provider.setup?.canAuthenticate === true;
}

function mapInteraction(
  interaction: NonNullable<ProviderAuthState["interaction"]>,
): WorkbenchProviderAuthInteraction {
  switch (interaction.type) {
    case "browser":
      return {
        type: "browser",
        url: interaction.url,
        acceptsCallback: interaction.acceptsCallback === true,
        requiresConsent: interaction.requiresConsent,
      };
    case "deviceCode":
      return { type: "deviceCode", url: interaction.url, code: interaction.userCode };
    case "credentials": {
      const [field] = interaction.fields;
      if (interaction.fields.length === 1 && field !== undefined && field.name === "code") {
        return { type: "code", prompt: field.label };
      }
      return {
        type: "credentials",
        fields: interaction.fields.map(({ name, label, secret }) => ({ name, label, secret })),
      };
    }
    case "terminal":
      return { type: "terminal" };
  }
}

function mapAuthState(state: ProviderAuthState): WorkbenchProviderAuthView {
  const interaction = state.interaction;
  return {
    phase: state.phase,
    ...(state.flowId === null ? {} : { flowId: state.flowId }),
    ...(interaction == null ? {} : { interaction: mapInteraction(interaction) }),
    ...(state.phase === "failed" && state.message !== null ? { error: state.message } : {}),
  };
}

function mapResponse(response: WorkbenchProviderAuthResponse): ProviderAuthResponse {
  if (response.type === "code") {
    return { type: "credentials", values: { code: response.value } };
  }
  return response;
}

interface InstanceHub {
  readonly subscribers: Set<(view: WorkbenchProviderAuthView) => void>;
  bridge: ClaudeAuthBridgeFlow | null;
  detachServer: (() => void) | null;
  lastServerPhase: WorkbenchProviderAuthPhase | null;
  lastBrowserUrl: string | null;
}

export function createEmbedProviders(session: EmbedSession): WorkbenchProviders {
  const hubs = new Map<string, InstanceHub>();

  const hub = (instanceId: string): InstanceHub => {
    let existing = hubs.get(instanceId);
    if (existing === undefined) {
      existing = {
        subscribers: new Set(),
        bridge: null,
        detachServer: null,
        lastServerPhase: null,
        lastBrowserUrl: null,
      };
      hubs.set(instanceId, existing);
    }
    return existing;
  };

  const refresh = async (instanceId?: string) => {
    const environmentId = await session.ready;
    unwrap(
      await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.refreshProviders,
        {
          environmentId,
          input: instanceId === undefined ? {} : { instanceId: ProviderInstanceId.make(instanceId) },
        },
        { reportFailure: false },
      ),
      "Could not refresh the provider list.",
    );
  };

  // The console renders one interaction at a time, so a code step must carry the
  // sign-in link itself or the link vanishes the moment the paste box appears.
  const notify = (instanceId: string, view: WorkbenchProviderAuthView) => {
    const owner = hub(instanceId);
    if (view.interaction === undefined && view.phase !== "verifying") {
      owner.lastBrowserUrl = null;
    }
    if (view.interaction?.type === "browser") owner.lastBrowserUrl = view.interaction.url;
    const delivered =
      view.interaction?.type === "code" &&
      view.interaction.url === undefined &&
      owner.lastBrowserUrl !== null
        ? { ...view, interaction: { ...view.interaction, url: owner.lastBrowserUrl } }
        : view;
    const deliver = () => {
      recordAuthDiag({
        event: "delivered",
        instanceId,
        phase: delivered.phase,
        subscribers: owner.subscribers.size,
        ...(delivered.interaction === undefined
          ? {}
          : {
              interaction: delivered.interaction.type,
              ...("url" in delivered.interaction && delivered.interaction.url !== undefined
                ? { url: delivered.interaction.url }
                : {}),
            }),
      });
      for (const subscriber of owner.subscribers) subscriber(delivered);
    };
    if (view.phase === "succeeded") {
      void refresh(instanceId)
        .catch(() => undefined)
        .then(deliver);
      return;
    }
    deliver();
  };

  const waitForProviders = async (
    environmentId: EnvironmentId,
  ): Promise<ReadonlyArray<ServerProvider>> => {
    for (let attempt = 0; attempt < PROVIDERS_WAIT_ATTEMPTS; attempt += 1) {
      const providers = appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId));
      if (providers !== null) return providers;
      await delay(PROVIDERS_WAIT_MS);
    }
    return [];
  };

  const findProvider = async (instanceId: string): Promise<ServerProvider> => {
    const environmentId = await session.ready;
    const provider = (await waitForProviders(environmentId)).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    if (provider === undefined) {
      throw new Error(`The machine lists no provider instance '${instanceId}'.`);
    }
    return provider;
  };

  const authTarget = async (instanceId: string) => {
    const environmentId = await session.ready;
    return { environmentId, input: { instanceId: ProviderInstanceId.make(instanceId) } };
  };

  const activeInteractionId = async (instanceId: string): Promise<string> => {
    const target = await authTarget(instanceId);
    const state = appAtomRegistry.get(serverEnvironment.providerAuthState(target));
    const interaction = state._tag === "Success" ? state.value.interaction : null;
    if (interaction == null) throw new Error("This sign-in has no pending interaction.");
    return interaction.id;
  };

  const startBridge = async (instanceId: string, mode: "login" | "logout") => {
    const environmentId = await session.ready;
    const owner = hub(instanceId);
    const flow = startClaudeAuthBridge({
      environmentId,
      instanceId: ProviderInstanceId.make(instanceId),
      mode,
      emit: (view) => {
        if (mode === "login") notify(instanceId, view);
      },
    });
    owner.bridge = flow;
    void flow.done.then(() => {
      if (owner.bridge === flow) owner.bridge = null;
    });
    return flow;
  };

  return {
    list: async () => {
      const environmentId = await session.ready;
      const providers = await waitForProviders(environmentId);
      return providers.map((provider) => ({
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName ?? provider.driver,
        status: provider.status,
        ...(provider.auth.email?.trim() ? { email: provider.auth.email.trim() } : {}),
        canAuthenticate: serverCanAuthenticate(provider) || canBridgeClaudeAuth(provider),
      }));
    },
    refresh: () => refresh(),
    subscribe: (instanceId, callback) => {
      const owner = hub(instanceId);
      owner.subscribers.add(callback);
      if (owner.detachServer === null) {
        void (async () => {
          const target = await authTarget(instanceId);
          if (owner.subscribers.size === 0 || owner.detachServer !== null) return;
          owner.detachServer = appAtomRegistry.subscribe(
            serverEnvironment.providerAuthState(target),
            (result) => {
              if (result._tag !== "Success" || owner.bridge !== null) return;
              const view = mapAuthState(result.value);
              if (view.phase === owner.lastServerPhase && view.interaction === undefined) return;
              owner.lastServerPhase = view.phase;
              notify(instanceId, view);
            },
            { immediate: true },
          );
        })();
      }
      return () => {
        owner.subscribers.delete(callback);
        if (owner.subscribers.size === 0) {
          owner.detachServer?.();
          owner.detachServer = null;
          owner.lastServerPhase = null;
        }
      };
    },
    start: async (instanceId, options) => {
      const provider = await findProvider(instanceId);
      if (serverCanAuthenticate(provider)) {
        const target = await authTarget(instanceId);
        const connection = readEmbedConnection();
        const loopback =
          connection !== null &&
          isLoopbackHost(new URL(connection.httpBaseUrl).hostname.toLowerCase());
        unwrap(
          await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.startProviderAuth,
            {
              environmentId: target.environmentId,
              input: {
                ...target.input,
                ...(options?.methodId === undefined ? {} : { methodId: options.methodId }),
                ...(loopback ? {} : { callbackMode: "client" as const }),
              },
            },
            { reportFailure: false },
          ),
          "Provider sign-in could not start.",
        );
        return;
      }
      if (canBridgeClaudeAuth(provider)) {
        if (hub(instanceId).bridge !== null) return;
        await startBridge(instanceId, "login");
        return;
      }
      throw new Error("This provider does not offer in-app sign-in.");
    },
    respond: async (instanceId, flowId, response) => {
      const bridge = hub(instanceId).bridge;
      if (bridge !== null && bridge.flowId === flowId) {
        await bridge.respond(response);
        return;
      }
      const target = await authTarget(instanceId);
      const interactionId = await activeInteractionId(instanceId);
      unwrap(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.respondProviderAuth,
          {
            environmentId: target.environmentId,
            input: {
              ...target.input,
              flowId,
              interactionId,
              response: mapResponse(response),
            },
          },
          { reportFailure: false },
        ),
        "The sign-in response was not accepted.",
      );
    },
    complete: async (instanceId, flowId, callbackUrl) => {
      const target = await authTarget(instanceId);
      unwrap(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.completeProviderAuth,
          {
            environmentId: target.environmentId,
            input: { ...target.input, flowId, callbackUrl },
          },
          { reportFailure: false },
        ),
        "The sign-in could not finish from the pasted address.",
      );
    },
    cancel: async (instanceId, flowId) => {
      const bridge = hub(instanceId).bridge;
      if (bridge !== null && bridge.flowId === flowId) {
        await bridge.cancel();
        return;
      }
      const target = await authTarget(instanceId);
      unwrap(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.cancelProviderAuth,
          { environmentId: target.environmentId, input: { ...target.input, flowId } },
          { reportFailure: false },
        ),
        "The sign-in could not be cancelled.",
      );
    },
    logout: async (instanceId) => {
      const provider = await findProvider(instanceId);
      if (!serverCanAuthenticate(provider) && canBridgeClaudeAuth(provider)) {
        const flow = await startBridge(instanceId, "logout");
        const outcome = await flow.done;
        if (outcome !== "succeeded") {
          throw new Error("The provider sign-out command did not finish successfully.");
        }
        await refresh(instanceId).catch(() => undefined);
        return;
      }
      const target = await authTarget(instanceId);
      unwrap(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.logoutProviderAuth,
          target,
          { reportFailure: false },
        ),
        "Provider sign-out failed.",
      );
      await refresh(instanceId).catch(() => undefined);
    },
  };
}
