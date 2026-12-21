const readNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Normalizes one raw `ProviderTokenUsageResult` payload into the composer's
 * token budget.
 *
 * A just-compacted session carries no occupancy — the numbers in that payload
 * describe the context the user discarded — so it is replaced by the summary's
 * size when the engine reported one, and by nothing at all otherwise. Every
 * path that feeds the composer (history pages, the `/token-usage` refresh, the
 * `/cost` result, the realtime `token_budget` frame) goes through here so none
 * of them can pin a stale or meaningless "0".
 */
export function toTokenBudget(usage: unknown): Record<string, unknown> | null {
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const record = usage as Record<string, unknown>;
  if (record.compacted !== true) {
    return record;
  }

  const summaryBytes = readNumber(record.summaryBytes);
  return summaryBytes > 0 ? { used: 0, summaryBytes } : null;
}

/**
 * UTF-8 size of the summary that replaced the conversation right after a
 * compaction; 0 whenever the budget carries none. Used by
 * `ComposerUsageStatusLine`, which shows it until the next turn reports tokens.
 */
export function readCompactionSummaryBytes(usage: Record<string, unknown> | null): number {
  return readNumber(usage?.summaryBytes);
}

/**
 * Formats a byte size for the post-compaction reading (the summary's text
 * length), where "1.2KB" is the number a user can compare against the summary
 * they can see in the transcript.
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0B';
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)}KB`;
  }
  return `${Math.round(bytes)}B`;
}
