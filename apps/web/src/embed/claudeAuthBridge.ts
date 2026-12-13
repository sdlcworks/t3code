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
const CODE_WITHOUT_URL_GRACE_MS = 2_000;
const FLOW_TIMEOUT_MS = 10 * 60_000;
const CONFIG_WAIT_MS = 500;
const CONFIG_WAIT_ATTEMPTS = 60;
const PTY_COLS = 1000;
const PTY_ROWS = 50;
const DIAG_KEY = "t3wb:auth-diag";
const DIAG_LIMIT = 50;

export const recordAuthDiag = (entry: Record<string, unknown>): void => {
  try {
    const raw = localStorage.getItem(DIAG_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : [];
    entries.push({ at: new Date().toISOString(), ...entry });
    localStorage.setItem(DIAG_KEY, JSON.stringify(entries.slice(-DIAG_LIMIT)));
  } catch {}
};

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
    clearTimers();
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

  let emittedBrowser = false;
  let emittedCode = false;
  let codePrompt: string | null = null;
  let sawVerifying = false;
  let fellBack = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let codeGraceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    if (codeGraceTimer !== null) clearTimeout(codeGraceTimer);
    fallbackTimer = null;
    codeGraceTimer = null;
  };

  // Incomplete escape sequences survive stripping, so a URL still arriving would
  // match too early and truncated; only a URL with output after it is complete.
  const completeSignInUrl = (text: string): string | null => {
    const match = SIGN_IN_URL.exec(text);
    if (match === null) return null;
    return match.index + match[0].length < text.length ? match[0] : null;
  };

  // The prompt line stays unterminated while it awaits input, so it counts as
  // complete once its input cursor arrives or a later line follows it.
  const completeCodePrompt = (text: string): string | null => {
    const match = CODE_PROMPT.exec(text);
    if (match === null) return null;
    const prompt = match[0].trim();
    if (prompt.endsWith(">")) return prompt;
    return text.slice(match.index + match[0].length).includes("\n") ? prompt : null;
  };

  let latestTranscript = "";
  let signInUrl: string | null = null;

  const record = (event: string, extra?: Record<string, unknown>) => {
    recordAuthDiag({
      flowId,
      mode: options.mode,
      event,
      urlSeen: signInUrl !== null,
      ...extra,
    });
  };

  const diagnose = (reason: string) => {
    console.warn(
      `[t3wb] claude auth bridge ${reason}; parsed terminal tail: ${JSON.stringify(latestTranscript.slice(-600))}`,
    );
  };

  let emittedCodeWithUrl = false;
  const emitCode = () => {
    if (codePrompt === null) return;
    if (emittedCode && (signInUrl === null || emittedCodeWithUrl)) return;
    emittedCode = true;
    emittedCodeWithUrl = signInUrl !== null;
    if (signInUrl === null) {
      diagnose("shows the paste prompt before any complete sign-in URL");
      record("code-without-url", { prompt: codePrompt, tail: latestTranscript.slice(-600) });
    } else {
      record("code", { prompt: codePrompt, url: signInUrl });
    }
    emit({
      phase: "waiting",
      flowId,
      interaction: {
        type: "code",
        prompt: codePrompt,
        ...(signInUrl === null ? {} : { url: signInUrl }),
      },
    });
  };

  const onOutput = (text: string) => {
    if (finished) return;
    const sentinel = EXIT_SENTINEL.exec(text);
    if (sentinel !== null) {
      clearTimers();
      record("exit", { code: sentinel[1] });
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
    const afterCommand = echoEnd === -1 ? text : text.slice(echoEnd + "auth login".length);
    latestTranscript = afterCommand;
    if (!emittedBrowser) {
      const url = completeSignInUrl(afterCommand);
      if (url !== null) {
        emittedBrowser = true;
        signInUrl = url;
        if (codeGraceTimer !== null) clearTimeout(codeGraceTimer);
        record("url", { url, tail: latestTranscript.slice(-600) });
        emit({
          phase: "waiting",
          flowId,
          interaction: { type: "browser", url, acceptsCallback: false, requiresConsent: false },
        });
        emitCode();
      }
    }
    if (codePrompt === null) {
      const prompt = completeCodePrompt(afterCommand);
      if (prompt !== null) {
        codePrompt = prompt;
        if (emittedBrowser) emitCode();
        else codeGraceTimer = setTimeout(emitCode, CODE_WITHOUT_URL_GRACE_MS);
      }
    }
    if (emittedCode && !sawVerifying && VERIFYING_LINE.test(afterCommand)) {
      sawVerifying = true;
      record("verifying");
      emit({ phase: "verifying", flowId });
    }
  };

  const run = async () => {
    record("start");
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
    await runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.close,
      { environmentId, input: { threadId: BRIDGE_THREAD_ID, deleteHistory: true } },
      { reportFailure: false },
    );
    if (finished) return;
    const openResult = await runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.open,
      {
        environmentId,
        input: {
          ...target,
          cwd: config.cwd,
          providerInstanceId: instanceId,
          cols: PTY_COLS,
          rows: PTY_ROWS,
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
        if (finished || emittedBrowser) return;
        if (codeGraceTimer !== null) clearTimeout(codeGraceTimer);
        fellBack = true;
        diagnose("found no complete sign-in URL before the parse deadline");
        record("fallback", { tail: latestTranscript.slice(-600) });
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
      clearTimers();
      record("cancelled");
      await write("\u0003");
      await delay(300);
      await finish({ phase: "cancelled", flowId });
    },
  };
}
