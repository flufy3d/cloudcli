/**
 * Model Context Window Service
 *
 * Single source of truth for the context window a model runs with when the
 * engine does not report one. Claude Code behind an Anthropic-compatible
 * gateway (for example the OpenCode inference endpoint) returns no
 * `modelUsage.contextWindow`, so the provider needs a local answer instead of
 * falling back to one server-wide default.
 *
 * The data source is the models.dev catalog the OpenCode CLI caches in its own
 * database (`kv` -> `models-dev:vN:catalog`, legacy `models-dev:catalog`). It is a
 * local read-only file, refreshed by the CLI itself, and carries `limit.context`
 * per `<family>/<modelId>`.
 *
 * Consumers: the Claude runtime and transcript reader (window denominator), and
 * the OpenCode models provider (same catalog parsing for picker metadata).
 *
 * @module model-context-window
 */

import { readObjectRecord } from '@/shared/utils.js';
import { readOpenCodeModelCatalogEntries } from '@/modules/providers/list/opencode/opencode-data-root.js';

/** One catalog record; only `limit.context` is read here. */
export type LocalModelCatalogEntry = Record<string, unknown>;

/**
 * Reads every `<family>/<modelId>` entry of the locally cached models.dev
 * catalog. Consumers: the OpenCode models provider (display names, effort
 * tiers) and `resolveModelContextWindow` below.
 *
 * Parsing is memoized by the shared OpenCode catalog reader, so a CLI refresh
 * is picked up on the next call without re-parsing the multi-megabyte payload
 * per request.
 */
export function readLocalModelCatalog(): Map<string, LocalModelCatalogEntry> {
  return readOpenCodeModelCatalogEntries();
}

/** `model=window,model2=window2`; explicit entries win over the catalog. */
function readConfiguredWindows(): Map<string, number> {
  const windows = new Map<string, number>();
  for (const part of (process.env.MODEL_CONTEXT_WINDOWS ?? '').split(',')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const modelId = part.slice(0, separator).trim();
    const window = Number(part.slice(separator + 1).trim());
    if (modelId && Number.isFinite(window) && window > 0) {
      windows.set(modelId, window);
    }
  }
  return windows;
}

function readContextLimit(entry: LocalModelCatalogEntry | undefined): number | null {
  const context = Number(readObjectRecord(entry?.limit)?.context);
  return Number.isFinite(context) && context > 0 ? context : null;
}

/** How far the cached catalog may speak for a caller's model. */
export type ModelContextWindowOptions = {
  /**
   * The caller's endpoint is the OpenCode gateway, whose catalog this is. Any
   * other endpoint must leave it false: the cache describes OpenCode's models,
   * not whatever gateway the user configured next.
   */
  allowCatalog?: boolean;
};

/**
 * Resolves the context window for one model id from local metadata.
 *
 * `MODEL_CONTEXT_WINDOWS` (exact id) always applies — it is the operator's
 * statement about this deployment. The cached models.dev catalog is consulted
 * only when the caller allows it (OpenCode gateway), and only through the
 * `opencode-go` / `opencode` families, which are the gateway's own model
 * declarations. A missing catalog or unknown model answers null so the caller
 * keeps its own fallback instead of guessing.
 */
export function resolveModelContextWindow(
  modelId: string | null | undefined,
  options: ModelContextWindowOptions = {},
): number | null {
  const id = modelId?.trim();
  if (!id) {
    return null;
  }

  const configured = readConfiguredWindows().get(id);
  if (configured) {
    return configured;
  }

  if (!options.allowCatalog) {
    return null;
  }

  const entries = readLocalModelCatalog();
  if (entries.size === 0) {
    return null;
  }

  for (const key of [`opencode-go/${id}`, `opencode/${id}`, id]) {
    const limit = readContextLimit(entries.get(key));
    if (limit) {
      return limit;
    }
  }

  return null;
}
