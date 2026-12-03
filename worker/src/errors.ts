/** A failure with a message safe to show the person who requested the video. */
export class JobError extends Error {
  constructor(
    public readonly userMessage: string,
    public readonly retryable = false,
    options?: { cause?: unknown },
  ) {
    super(userMessage, options);
    this.name = "JobError";
  }
}

export class CancelledError extends Error {
  constructor() {
    super("Job was removed or reassigned");
    this.name = "CancelledError";
  }
}

export class ShutdownError extends Error {
  constructor() {
    super("Worker is shutting down");
    this.name = "ShutdownError";
  }
}

function summarizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine =
    raw
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? raw.trim();
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine;
}

/** Map browser / DNS / encoder errors to clear, diagnostic messages. */
export function toJobError(err: unknown): JobError {
  if (err instanceof JobError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const summary = summarizeError(err);

  const rules: [RegExp, string | (() => string), boolean][] = [
    [
      /EAI_AGAIN|EAI_FAIL|ETIMEDOUT|ESERVFAIL|SERVFAIL|ERR_DNS_/i,
      () =>
        `DNS lookup temporarily failed (${summary}). Check your network or DNS resolver and try again.`,
      true,
    ],
    [
      /ERR_NAME_NOT_RESOLVED|ENOTFOUND/i,
      () => `We couldn't find that website (${summary}). Check the address and try again.`,
      false,
    ],
    [
      /Executable doesn't exist|Failed to launch|browserType\.launch|Cannot find.*(chromium|chrome|msedge)/i,
      () =>
        `Could not launch Chromium or Microsoft Edge (${summary}). Run \`npx playwright install chromium\`, install Edge/Chrome, or set CHROMIUM_PATH.`,
      false,
    ],
    [
      /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i,
      () => `The website refused or closed the connection (${summary}).`,
      false,
    ],
    [
      /ERR_CERT|SSL|certificate/i,
      () => `The website's security certificate isn't valid (${summary}).`,
      false,
    ],
    [/ERR_TOO_MANY_REDIRECTS/i, "The website keeps redirecting and never loads.", false],
    [
      /ERR_BLOCKED_BY_CLIENT|ERR_ACCESS_DENIED/i,
      () => `Access to the website was blocked (${summary}).`,
      false,
    ],
    [
      /Timeout .*page\.goto|navigation timeout|ERR_TIMED_OUT/i,
      () => `The homepage timed out while loading (${summary}).`,
      true,
    ],
    [
      /Target (page, context or browser )?(has been )?closed|Browser closed|crash/i,
      () => `The recording browser crashed (${summary}). We'll try again.`,
      true,
    ],
    [/Could not run the video encoder|ffmpeg could not start/i, () => summary, false],
    [/ffmpeg/i, () => `Encoding the video failed: ${summary}`, true],
  ];

  for (const [re, textOrFn, retryable] of rules) {
    if (re.test(msg)) {
      const text = typeof textOrFn === "function" ? textOrFn() : textOrFn;
      return new JobError(text, retryable, { cause: err });
    }
  }

  return new JobError(`Something went wrong while recording: ${summary || "Unknown error"}`, true, {
    cause: err,
  });
}
