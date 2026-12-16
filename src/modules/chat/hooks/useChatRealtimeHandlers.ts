import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { ServerEvent } from '@/shared/context/WebSocketContext';
import type { ApprovalNoteStatus, SteerOutcome, SideQuestionEvent } from '@/shared/types';
import { showCompletionTitleIndicator } from '@/shared/utils';
import { approvalNoteStatusStore } from '@/modules/chat/utils/approvalNoteStatusStore';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import type { MarkSessionIdle, MarkSessionProcessing, PendingPermissionRequest, ProjectSession, LLMProvider } from '@/shared/types';
import type { ServerEventDirective } from '@/modules/chat/utils/sessionTimelineStore';
import { toTokenBudget } from '@/modules/chat/utils/contextUsage';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

const isActionablePermissionRequest = (request: { toolName?: unknown } | null | undefined): boolean => {
  return request?.toolName !== 'ExitPlanMode' && request?.toolName !== 'exit_plan_mode';
};

const hasActionablePermissionRequests = (requests: Array<{ toolName?: unknown }> | null | undefined): boolean => {
  return Array.isArray(requests) && requests.some((request) => isActionablePermissionRequest(request));
};

type UseChatRealtimeHandlersArgs = {
  isActive: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  setTokenBudget: (budget: Record<string, unknown> | null) => void;
  pendingPermissionRequests: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /** When each session's `chat.subscribe` was last sent; guards stale idle acks. */
  statusCheckSentAtRef: MutableRefObject<Map<string, number>>;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  onWebSocketReconnect?: () => void;
  /**
   * Reports what became of a message sent into a running turn, so the
   * composer can settle its card: the server's acceptance or refusal, and —
   * for every live user message, steered or not — `delivered` with its id.
   */
  onSteerOutcome?: (sessionId: string, messageId: string, outcome: SteerOutcome) => void;
  requestLatestMessages: (sessionId: string, allowNetwork?: boolean) => Promise<void>;
  sessionStore: SessionStore;
}

/* ------------------------------------------------------------------ */
/*  Hook                                                              */
/* ------------------------------------------------------------------ */

/**
 * The side-effect layer of the realtime pipeline. Every frame goes through
 * `sessionStore.applyServerEvent`, which owns what a frame *means* to the
 * timeline (flush gate, upserts, truncation, stream lifecycle, resume seq —
 * see the store's routing table); this hook only executes the app reactions
 * the store reports: sounds, permission lists, processing state, refreshes.
 * Every frame is keyed by the stable app session id, so there is no
 * session-id handoff, no provider branching, and no navigation here.
 */
export function useChatRealtimeHandlers({
  isActive,
  subscribe,
  provider,
  selectedSession,
  currentSessionId,
  setTokenBudget,
  pendingPermissionRequests,
  setPendingPermissionRequests,
  statusCheckSentAtRef,
  onSessionProcessing,
  onSessionIdle,
  onWebSocketReconnect,
  onSteerOutcome,
  requestLatestMessages,
  sessionStore,
}: UseChatRealtimeHandlersArgs) {
  // Session switches can send `chat.subscribe` before this effect has a chance
  // to rebind the websocket listener. Read the visible session id from a ref
  // so a fast `chat_subscribed` ack is matched against the current view, not
  // the previous render's closed-over selection.
  const activeViewSessionIdRef = useRef<string | null>(selectedSession?.id || currentSessionId || null);
  activeViewSessionIdRef.current = selectedSession?.id || currentSessionId || null;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Keep the latest pending-permission snapshot available to the websocket
  // listener so back-to-back permission events can dedupe and re-arm the
  // notification sound before React finishes a rerender.
  const pendingPermissionRequestsRef = useRef(pendingPermissionRequests);
  const sessionHadBackgroundTasksRef = useRef<Map<string, boolean>>(new Map());

  useEffect(() => {
    pendingPermissionRequestsRef.current = pendingPermissionRequests;
  }, [pendingPermissionRequests]);

  useEffect(() => {
    const handleEvent = (msg: ServerEvent) => {
      if (!msg.kind) {
        return;
      }

      // Transport-synthesized (no timeline state; the store never sees it).
      if (msg.kind === 'websocket_reconnected') {
        onWebSocketReconnect?.();
        return;
      }

      // Steer bookkeeping — owned by useChatComposerState's pendingSteers.
      // `chat_steer_accepted` and the STEER_UNAVAILABLE protocol error are
      // free-shaped frames, never transcript rows.
      const freeFrame = msg as unknown as { kind?: unknown; sessionId?: unknown; messageId?: unknown; code?: unknown };
      if (freeFrame.kind === 'chat_steer_accepted') {
        if (typeof freeFrame.sessionId === 'string' && typeof freeFrame.messageId === 'string') {
          onSteerOutcome?.(freeFrame.sessionId, freeFrame.messageId, 'accepted');
        }
        return;
      }
      if (freeFrame.kind === 'protocol_error' && freeFrame.code === 'STEER_UNAVAILABLE') {
        if (typeof freeFrame.sessionId === 'string' && typeof freeFrame.messageId === 'string') {
          onSteerOutcome?.(freeFrame.sessionId, freeFrame.messageId, 'refused');
        }
        return;
      }
      // A user message on the live stream is a steered message the agent just
      // read (the turn's own prompt is never echoed); the composer drops its
      // card if it is one of its own. The echo's id is the engine's generated
      // one, so the pairing prefers the client message id the provider echoes
      // back on the row when it has one (Codex's `clientId`).
      const liveFrame = msg as unknown as { kind?: unknown; sessionId?: unknown; role?: unknown; id?: unknown; clientMessageId?: unknown };
      if (liveFrame.kind === 'text' && liveFrame.role === 'user' && typeof liveFrame.id === 'string') {
        const echoId = typeof liveFrame.clientMessageId === 'string' && liveFrame.clientMessageId
          ? liveFrame.clientMessageId
          : liveFrame.id;
        onSteerOutcome?.(
          typeof liveFrame.sessionId === 'string' ? liveFrame.sessionId : (activeViewSessionIdRef.current ?? ''),
          echoId,
          'delivered',
        );
      }

      // A side question never touches the session's transcript: it goes to
      // the side-question store, for whichever session it names, and never
      // falls through to the transcript handling below.
      if (msg.kind === 'side_question') {
        sideQuestionStore.applyEvent(msg as unknown as SideQuestionEvent);
        return;
      }

      if (msg.kind === 'approval_note_status') {
        const noteFrame = msg as unknown as { approvalNote?: ApprovalNoteStatus; sessionId?: string };
        if (noteFrame.approvalNote && typeof noteFrame.approvalNote === 'object') {
          const targetSessionId =
            (typeof noteFrame.sessionId === 'string' && noteFrame.sessionId)
            || noteFrame.approvalNote.sessionId;
          if (targetSessionId) {
            approvalNoteStatusStore.applyEvent({
              ...noteFrame.approvalNote,
              sessionId: targetSessionId,
            });
          }
        }
        return;
      }

      // Sidebar/global events — owned by useProjectsState; queued-message
      // starts — owned by useQueuedMessageSync. `session_removed` carries a
      // batch of `sessionIds` and no sessionId of its own, so the store must
      // never see it: the unknown-kind fallback would attach it to whichever
      // session is being viewed. Scheduled-list changes are owned by
      // useScheduledMessages.
      if (
        msg.kind === 'session_upserted'
        || msg.kind === 'session_removed'
        || msg.kind === 'scheduled_jobs_changed'
        || msg.kind === 'loading_progress'
        || msg.kind === 'queued_message_dispatched'
        || msg.kind === 'scheduled_messages_changed'
      ) {
        return;
      }

      const directive = sessionStore.applyServerEvent(msg, {
        fallbackSessionId: activeViewSessionIdRef.current,
        provider,
      });
      if (!directive) {
        return;
      }

      executeDirective(directive);
    };

    /** Runs the app reactions one frame requires. No timeline state in here. */
    function executeDirective(directive: ServerEventDirective): void {
      switch (directive.effect) {
        case 'chat_subscribed': {
          // The ack's `lastSeq` is already merged into the store. `stale`
          // means the replay cursor predates the server's replay buffer, so
          // replay cannot bridge the reconnect gap and a REST refresh must
          // reconcile.
          if (directive.stale) {
            void requestLatestMessages(directive.sessionId, isActiveRef.current);
          }

          if (directive.isProcessing || sessionStore.hasPendingBackgroundWork(directive.sessionId)) {
            onSessionProcessing?.(directive.sessionId, {
              background: !directive.isProcessing,
            });
            if (sessionStore.hasPendingBackgroundWork(directive.sessionId)) {
              sessionHadBackgroundTasksRef.current.set(directive.sessionId, true);
            }
          } else {
            // Idle ack: ignore it if a newer request started after the
            // subscribe was sent — the ack describes the older state.
            onSessionIdle?.(directive.sessionId, {
              ifStartedBefore: statusCheckSentAtRef.current.get(directive.sessionId),
            });
          }

          if (directive.approvalNoteStatuses?.length) {
            approvalNoteStatusStore.hydrateSession(directive.sessionId, directive.approvalNoteStatuses);
          }

          if (directive.sessionId === activeViewSessionIdRef.current && directive.pendingPermissions) {
            // Shape-check every entry: a bare request-id (or any malformed
            // row) would render a card with an empty tool badge whose buttons
            // are silently dropped because requestId is undefined.
            const nextPendingPermissionRequests = directive.pendingPermissions.filter(
              (entry): entry is PendingPermissionRequest =>
                typeof entry === 'object' && entry !== null &&
                typeof (entry as PendingPermissionRequest).requestId === 'string',
            );
            const hadActionablePermissionRequests = hasActionablePermissionRequests(pendingPermissionRequestsRef.current);
            const hasPendingActionablePermissionRequests = hasActionablePermissionRequests(nextPendingPermissionRequests);

            pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
            setPendingPermissionRequests(nextPendingPermissionRequests);

            if (hasPendingActionablePermissionRequests && !hadActionablePermissionRequests) {
              void playSessionNotification({ event: 'attention', sessionId: directive.sessionId });
            }
          }
          return;
        }

        case 'protocol_error': {
          // A rejected stop is not a terminal event. The store has shown the
          // error, but only the runtime can settle the foreground/background
          // state and release queued input.
          console.error('[Chat] Protocol error:', directive.code, directive.error);
          if (directive.code === 'NO_SUCH_TASK' || directive.code === 'TASK_ID_REQUIRED'
            || directive.code === 'TASK_STOP_FAILED' || directive.code === 'ABORT_FAILED') {
            return;
          }
          onSessionIdle?.(directive.sessionId);
          return;
        }

        case 'complete': {
          const { sessionId, success, aborted } = directive;
          // `complete` is the unified terminal event — every provider run ends
          // with exactly one, regardless of success, failure, or abort (the
          // store settled unpaired tool cards before this ran). The indicator
          // derives from the processing map, so deleting the entry hides it
          // immediately and atomically.
          const backgroundPending = Boolean(sessionId && sessionStore.hasPendingBackgroundWork(sessionId));
          if (sessionId && backgroundPending && success && !aborted) {
            onSessionProcessing?.(sessionId, { background: true });
          } else {
            onSessionIdle?.(sessionId);
            if (aborted || !success) {
              onSessionIdle?.(sessionId, { backgroundOnly: true });
            }
          }
          if (sessionId === activeViewSessionIdRef.current) {
            pendingPermissionRequestsRef.current = [];
            setPendingPermissionRequests([]);
          }

          if (aborted || !success) {
            if (sessionId) {
              sessionHadBackgroundTasksRef.current.delete(sessionId);
            }
          }

          if (!aborted) {
            // Celebrate only successful runs (failed runs end with success: false).
            // If background tasks are still running, defer celebration until they complete.
            const hasRunningBgTasks = Boolean(
              sessionId && sessionStore.hasPendingBackgroundWork(sessionId),
            );
            if (sessionId && hasRunningBgTasks) {
              sessionHadBackgroundTasksRef.current.set(sessionId, true);
            }
            if (success && !hasRunningBgTasks) {
              if (sessionId) {
                sessionHadBackgroundTasksRef.current.delete(sessionId);
              }
              showCompletionTitleIndicator();
              void playSessionNotification({ event: 'finished', sessionId: sessionId ?? undefined });
            }
          }

          // Sync the viewed conversation with the now-persisted transcript on
          // every terminal outcome (including aborted runs) so the settling
          // overlay hands off cleanly. Non-viewed sessions stay marked settling
          // in the store and refresh automatically when switched back into view.
          if (sessionId && sessionId === activeViewSessionIdRef.current) {
            void requestLatestMessages(sessionId, isActiveRef.current);
          }
          return;
        }

        case 'status': {
          if (directive.text === 'token_budget') {
            // The badge measures the conversation on screen, and every
            // session's frames arrive on the same socket, so a budget frame
            // is only the viewed session's business: without this check two
            // live runs traded the badge back and forth, and a brand-new
            // session inherited an occupancy it had never spent.
            const viewedSessionId = activeViewSessionIdRef.current;
            if (directive.tokenBudget && viewedSessionId && directive.sessionId === viewedSessionId) {
              // A just-compacted session reports `compacted: true` with `used: 0`;
              // those numbers describe the context the user discarded, so the
              // badge falls back to the summary's size (see `toTokenBudget`).
              setTokenBudget(toTokenBudget(directive.tokenBudget));
            }
          } else if (directive.text === 'background_tasks' && directive.sessionId) {
            if (sessionStore.hasPendingBackgroundWork(directive.sessionId)) {
              sessionHadBackgroundTasksRef.current.set(directive.sessionId, true);
              onSessionProcessing?.(directive.sessionId, { background: true });
            } else if (sessionHadBackgroundTasksRef.current.get(directive.sessionId)) {
              sessionHadBackgroundTasksRef.current.delete(directive.sessionId);
              onSessionIdle?.(directive.sessionId, {
                backgroundOnly: true,
              });
              showCompletionTitleIndicator();
              void playSessionNotification({ event: 'finished', sessionId: directive.sessionId });
              // Reconcile spontaneous background reports and resumed subagent
              // cards with persisted history once background work finishes.
              const allowNetwork = isActiveRef.current && directive.sessionId === activeViewSessionIdRef.current;
              void requestLatestMessages(directive.sessionId, allowNetwork);
            }
          } else if (directive.text && directive.sessionId) {
            onSessionProcessing?.(directive.sessionId, {
              statusText: directive.text,
              canInterrupt: directive.canInterrupt,
              background: sessionStore.hasPendingBackgroundWork(directive.sessionId),
            });
          }
          return;
        }

        case 'permission_request': {
          if (!directive.requestId) {
            return;
          }
          if (isActionablePermissionRequest({ toolName: directive.toolName })) {
            void playSessionNotification({ event: 'attention', sessionId: directive.sessionId ?? undefined });
          }

          if (directive.sessionId === activeViewSessionIdRef.current) {
            const previousPendingPermissionRequests = pendingPermissionRequestsRef.current;
            if (!previousPendingPermissionRequests.some((request) => request.requestId === directive.requestId)) {
              const nextPendingPermissionRequests = [...previousPendingPermissionRequests, {
                requestId: directive.requestId,
                toolName: directive.toolName,
                input: directive.input,
                context: directive.context,
                sessionId: directive.sessionId,
                receivedAt: new Date(),
              }];

              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          if (directive.sessionId) {
            onSessionProcessing?.(directive.sessionId);
          }
          return;
        }

        case 'permission_resolved':
        case 'permission_cancelled': {
          if (directive.requestId && directive.sessionId === activeViewSessionIdRef.current) {
            const current = pendingPermissionRequestsRef.current;
            const nextPendingPermissionRequests = current.filter(
              (request: PendingPermissionRequest) => request.requestId !== directive.requestId,
            );

            if (nextPendingPermissionRequests.length !== current.length) {
              pendingPermissionRequestsRef.current = nextPendingPermissionRequests;
              setPendingPermissionRequests(nextPendingPermissionRequests);
            }
          }
          return;
        }
      }
    }

    return subscribe(handleEvent);
  }, [
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  ]);
}
