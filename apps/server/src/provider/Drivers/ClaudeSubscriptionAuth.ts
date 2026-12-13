import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

const METHOD_ID = "claude-subscription";
const SIGN_IN_URL = /https:\/\/\S+/;
const CODE_PROMPT = /(?:paste|enter)\b.*\bcode\b/i;
const FAILURE_LINE = /^.*(?:couldn't log in|login failed|sign-?in failed).*$/im;
const URL_FALLBACK_MS = 30_000;
const CODE_WITHOUT_URL_GRACE_MS = 2_000;
const TRANSCRIPT_LIMIT = 16_384;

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

const plainText = (output: string): string =>
  output.replace(ANSI_SEQUENCES, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");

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

export const makeClaudeSubscriptionAuth = Effect.fn("makeClaudeSubscriptionAuth")(function* (
  options: {
    readonly instanceId: ProviderInstanceId;
    readonly binaryPath: string;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly continuationKey: string;
  },
) {
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  if (Option.isNone(pty)) return null;

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail, cause });

  const spawnCli = (args: ReadonlyArray<string>) =>
    pty.value
      .spawn({
        shell: options.binaryPath,
        args: [...args],
        cwd: options.cwd,
        cols: 1000,
        rows: 50,
        env: options.environment,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start the Claude sign-in command.", cause),
        ),
      );

  const watchCli = Effect.fnUntraced(function* (process: PtyAdapter.PtyProcess) {
    const exited = yield* Deferred.make<number>();
    const output = yield* Queue.sliding<string>(256);
    const detachData = process.onData((data) => {
      Queue.offerUnsafe(output, data.slice(-TRANSCRIPT_LIMIT));
    });
    const detachExit = process.onExit(({ exitCode }) => {
      Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        detachData();
        detachExit();
        try {
          process.kill();
        } catch {}
      }),
    );
    return { exited, output };
  });

  const authenticate = Effect.fnUntraced(function* (
    _methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const process = yield* spawnCli(["auth", "login"]);
    const { exited, output } = yield* watchCli(process);
    let transcript = "";
    let outputOffset = 0;
    let sawUrl = false;
    let sawCode = false;
    let codePrompt: string | null = null;
    let fellBack = false;
    const updateTerminal = () =>
      context.setInteraction(
        {
          type: "terminal",
          id: "terminal",
          output: transcript.slice(-TRANSCRIPT_LIMIT),
          outputOffset,
        },
        (response) =>
          response.type === "terminal"
            ? Effect.try({
                try: () => {
                  if (response.size) process.resize(response.size.cols, response.size.rows);
                  if (response.data)
                    process.write(PtyAdapter.ptyInput(response.data, response.binary));
                },
                catch: () =>
                  failure("respond", "The Claude sign-in terminal is no longer available."),
              })
            : Effect.void,
      );
    const fallBack = Effect.suspend(() => {
      fellBack = true;
      return updateTerminal();
    });
    const setCodeInteraction = () =>
      Effect.suspend(() => {
        sawCode = true;
        return context.setInteraction(
          {
            type: "credentials",
            id: "code",
            fields: [{ name: "code", label: "Paste the code from your browser", secret: true }],
          },
          (response) =>
            response.type === "credentials"
              ? Effect.gen(function* () {
                  const code = (response.values.code ?? "").replaceAll(/[\r\n]/g, "").trim();
                  if (code.length === 0)
                    return yield* failure("respond", "Paste the code from your browser first.");
                  yield* Effect.try({
                    try: () => process.write(`${code}\r`),
                    catch: () =>
                      failure("respond", "The Claude sign-in terminal is no longer available."),
                  });
                  yield* context.verifying;
                })
              : Effect.void,
        );
      });
    const handleChunk = Effect.fnUntraced(function* (data: string) {
      outputOffset += data.length;
      transcript = (transcript + data).slice(-TRANSCRIPT_LIMIT);
      if (fellBack) return yield* updateTerminal();
      const text = plainText(transcript);
      if (!sawUrl) {
        const url = completeSignInUrl(text);
        if (url !== null) {
          sawUrl = true;
          yield* context.setInteraction({
            type: "browser",
            id: "browser",
            url,
            requiresConsent: false,
            acceptsCallback: false,
          });
          if (codePrompt !== null && !sawCode) yield* setCodeInteraction();
        }
      }
      if (codePrompt === null) {
        const prompt = completeCodePrompt(text);
        if (prompt !== null) {
          codePrompt = prompt;
          if (sawUrl && !sawCode) yield* setCodeInteraction();
          else
            yield* Effect.sleep(CODE_WITHOUT_URL_GRACE_MS).pipe(
              Effect.andThen(Effect.suspend(() => (sawCode ? Effect.void : setCodeInteraction()))),
              Effect.forkScoped,
            );
        }
      }
    });
    yield* Queue.take(output).pipe(
      Effect.flatMap(handleChunk),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.sleep(URL_FALLBACK_MS).pipe(
      Effect.andThen(Effect.suspend(() => (sawUrl ? Effect.void : fallBack))),
      Effect.forkScoped,
    );
    const exitCode = yield* Deferred.await(exited);
    yield* context.verifying;
    if (exitCode !== 0) {
      const detail = FAILURE_LINE.exec(plainText(transcript))?.[0]?.trim();
      return yield* failure(
        "verify",
        detail ?? "The Claude login command did not finish successfully.",
      );
    }
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const process = yield* spawnCli(["auth", "logout"]);
      const { exited } = yield* watchCli(process);
      const exitCode = yield* Deferred.await(exited).pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () => Effect.fail(failure("logout", "Claude sign-out did not finish in time.")),
        }),
      );
      if (exitCode !== 0)
        return yield* failure("logout", "The Claude logout command did not finish successfully.");
    }),
  );

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.continuationKey },
    methods: Effect.succeed([
      {
        id: METHOD_ID,
        name: "Claude account",
        description: null,
        type: "terminal" as const,
      },
    ]),
    defaultMethodId: METHOD_ID,
    authenticate,
    logout,
  });
});
