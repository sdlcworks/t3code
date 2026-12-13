import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { terminalOutputText } from "@t3tools/client-runtime/state/terminal";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

import { randomUUID } from "../lib/utils";
import { resolveOnboardingProviderLoginCommand } from "../onboarding/providerReadiness.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { terminalEnvironment } from "../state/terminal";
import type { WorkbenchProviderAuthResponse, WorkbenchProviderAuthView } from "./providers";

const BRIDGE_THREAD_ID = "t3wb-provider-auth";
const EXIT_SENTINEL = /__t3wb_claude_auth_exit:(\d+)__/;
const SIGN_IN_URL = /https:\/\/\S+/;
const CODE_PROMPT = /^.*(?:paste|enter)\b.*\bcode\b.*$/im;
const FAILURE_LINE = /^.*(?:couldn't log in|login failed|sign-?in failed).*$/im;
const VERIFYING_LINE = /signing in/i;
const PARSE_FALLBACK_MS = 25_000;
const FLOW_TIMEOUT_MS = 10 * 60_000;
const CONFIG_WAIT_MS = 500;
const CONFIG_WAIT_ATTEMPTS = 60;

const ANSI_SEQUENCES = new RegExp(
  [
    "\u001b\\][^\u0007\u001b]*(?:\u0007|\u001b\\\\)",
    "\u001b\\[[0-9;?]*[0-9A-Za-z]",
    "\u001b[()#][0-9A-Za-z]",
    "\u001b[=>]",
    "[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f]",
  ].join("|"),
  "g",
);

function plainText(output: string): string {
  return output.replace(ANSI_SEQUENCES, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServerConfig(environmentId: EnvironmentId) {
  for (let attempt = 0; attempt < CONFIG_WAIT_ATTEMPTS; attempt += 1) {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config !== null) return config;
    await delay(CONFIG_WAIT_MS);
  }
  return null;
}

export function canBridgeClaudeAuth(provider: ServerProvider): boolean {
  return provider.driver === "claudeAgent" && provider.enabled && provider.installed;
}

export interface ClaudeAuthBridgeFlow {
  readonly flowId: string;
  readonly respond: (response: WorkbenchProviderAuthResponse) => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly done: Promise<"succeeded" | "failed" | "cancelled">;
}

export function startClaudeAuthBridge(options: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly mode: "login" | "logout";
  readonly emit: (view: WorkbenchProviderAuthView) => void;
}): ClaudeAuthBridgeFlow {
  const { environmentId, instanceId } = options;
  const flowId = randomUUID();
  const terminalId = `t3wb-auth-${flowId}`;
  const target = { threadId: BRIDGE_THREAD_ID, terminalId };
  let finished = false;
  let detachOutput: (() => void) | null = null;
  let opened = false;
  let settle: (outcome: "succeeded" | "failed" | "cancelled") => void = () => {};
  const done = new Promise<"succeeded" | "failed" | "cancelled">((resolve) => {
    settle = resolve;
  });

  const emit = (view: WorkbenchProviderAuthView) => {
    if (!finished) options.emit(view);
  };

  const cleanup = async () => {
    detachOutput?.();
    detachOutput = null;
    if (!opened) return;
    opened = false;
    await runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.close,
      { environmentId, input: { ...target, deleteHistory: true } },
      { reportFailure: false },
    );
  };

  const finish = async (view: WorkbenchProviderAuthView | null) => {
    if (finished) return;
    if (view !== null) options.emit(view);
    finished = true;
    await cleanup();
    settle(
      view?.phase === "succeeded" || view?.phase === "cancelled" ? view.phase : "failed",
    );
  };

  const write = (data: string) =>
    runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.write,
      { environmentId, input: { ...target, data } },
      { reportFailure: false },
    );

  let sawUrl = false;
  let sawCode = false;
  let sawVerifying = false;
  let fellBack = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const onOutput = (text: string) => {
    if (finished) return;
    const sentinel = EXIT_SENTINEL.exec(text);
    if (sentinel !== null) {
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      if (sentinel[1] === "0") {
        void finish({ phase: "succeeded", flowId });
      } else {
        const failure = FAILURE_LINE.exec(text)?.[0]?.trim();
        void finish({
          phase: "failed",
          flowId,
          error: failure ?? "The provider login command did not finish successfully.",
        });
      }
      return;
    }
    if (options.mode === "logout" || fellBack) return;
    const echoEnd = text.indexOf("auth login");
    const afterCommand = echoEnd === -1 ? "" : text.slice(echoEnd + "auth login".length);
    if (!sawUrl) {
      const url = SIGN_IN_URL.exec(afterCommand)?.[0];
      if (url !== undefined) {
        sawUrl = true;
        emit({
          phase: "waiting",
          flowId,
          interaction: { type: "browser", url, acceptsCallback: false, requiresConsent: false },
        });
      }
    }
    if (sawUrl && !sawCode) {
      const prompt = CODE_PROMPT.exec(afterCommand)?.[0]?.trim();
      if (prompt !== undefined) {
        sawCode = true;
        emit({ phase: "waiting", flowId, interaction: { type: "code", prompt } });
      }
    }
    if (sawCode && !sawVerifying && VERIFYING_LINE.test(afterCommand)) {
      sawVerifying = true;
      emit({ phase: "verifying", flowId });
    }
  };

  const run = async () => {
    emit({ phase: "starting", flowId });
    const config = await waitForServerConfig(environmentId);
    const provider = config?.providers.find((candidate) => candidate.instanceId === instanceId);
    if (config === null || provider === undefined) {
      await finish({
        phase: "failed",
        flowId,
        error: "The machine's provider settings are not available yet.",
      });
      return;
    }
    const platform = config.environment.platform.os;
    const login = resolveOnboardingProviderLoginCommand(provider, config.settings, platform);
    const command = options.mode === "login" ? login : login.replace(/auth login$/, "auth logout");
    const openResult = await runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.open,
      {
        environmentId,
        input: {
          ...target,
          cwd: config.cwd,
          providerInstanceId: instanceId,
          cols: 120,
          rows: 40,
        },
      },
      { reportFailure: false },
    );
    if (finished) return;
    if (openResult._tag !== "Success") {
      await finish({
        phase: "failed",
        flowId,
        error: "Could not open the provider sign-in terminal.",
      });
      return;
    }
    opened = true;
    detachOutput = appAtomRegistry.subscribe(
      terminalEnvironment.attach({
        environmentId,
        input: { ...target, cwd: config.cwd, providerInstanceId: instanceId },
      }),
      (result) => {
        if (result._tag !== "Success") return;
        onOutput(plainText(terminalOutputText(result.value.output)));
      },
      { immediate: true },
    );
    if (platform === "windows") {
      fellBack = true;
      emit({ phase: "waiting", flowId, interaction: { type: "terminal" } });
    }
    const wrote = await write(`${command}; printf '__t3wb_claude_auth_exit:%s__\\n' "$?"\n`);
    if (wrote._tag !== "Success") {
      await finish({
        phase: "failed",
        flowId,
        error: "Could not run the provider login command.",
      });
      return;
    }
    if (options.mode === "login" && !fellBack) {
      fallbackTimer = setTimeout(() => {
        if (finished || sawUrl) return;
        fellBack = true;
        emit({ phase: "waiting", flowId, interaction: { type: "terminal" } });
      }, PARSE_FALLBACK_MS);
    }
    setTimeout(() => {
      void finish(finished ? null : { phase: "failed", flowId, error: "Sign-in expired." });
    }, FLOW_TIMEOUT_MS);
  };
  void run();

  return {
    flowId,
    done,
    respond: async (response) => {
      if (finished) throw new Error("This sign-in is no longer active.");
      if (response.type !== "code") {
        throw new Error("This sign-in only accepts a pasted code.");
      }
      const value = response.value.replaceAll(/[\r\n]/g, "").trim();
      if (value.length === 0) throw new Error("Paste the code from your browser first.");
      const wrote = await write(`${value}\r`);
      if (wrote._tag !== "Success") {
        throw new Error("The provider sign-in terminal is no longer available.");
      }
      if (!sawVerifying) {
        sawVerifying = true;
        emit({ phase: "verifying", flowId });
      }
    },
    cancel: async () => {
      if (finished) return;
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      await write("\u0003");
      await delay(300);
      await finish({ phase: "cancelled", flowId });
    },
  };
}
