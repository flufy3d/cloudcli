import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type {
  ActiveBackgroundTask,
  Project,
  ProjectSession,
  SessionActivityMap,
} from '@/shared/types';

/**
 * Stop in the background phase must do something.
 *
 * Claude's runtime reports background-only work as `background` activity, and
 * its activity tab renders a Stop button for it. The composer's abort handler
 * used to gate on `canAbortSession`, which excluded background-only work, so
 * the button silently did nothing: tasks and the held CLI process kept going.
 * The composer's own Stop now ends the held session; the task strip keeps its
 * narrower per-task stop.
 */

const project: Project = {
  projectId: 'project-1', name: 'project-1', fullPath: '/tmp/project-1', displayName: 'Project 1',
};
const session = { id: 'session-1', summary: 'session-1' } as ProjectSession;
const task: ActiveBackgroundTask = {
  id: 'toolu_bash', taskId: 'bash-1', toolName: 'Bash', command: 'npm test', startedAt: 1,
};

const backgroundOnly: SessionActivityMap = new Map([[
  session.id, { statusText: null, canInterrupt: true, startedAt: 1, background: true },
]]);

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    success: true, data: { messages: [], total: 0, hasMore: false, commands: [], skills: [] },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
});

afterEach(() => vi.unstubAllGlobals());

test('background-only work reports the session as abortable', async () => {
  const sendMessage = vi.fn((_event: unknown) => undefined);
  const { result } = renderHook(() => {
    const sessionStore = useSessionStore();
    return useChatSessionState({
      isActive: true, selectedProject: project, selectedSession: session,
      ws: null, sendMessage, resetStreamingState: () => {}, statusCheckSentAtRef: { current: new Map() },
      sessionStore, showThinking: false, processingSessions: backgroundOnly,
    });
  });

  await waitFor(() => expect(result.current.isLoadingSessionMessages).toBe(false));
  assert.equal(result.current.isProcessing, false, 'background-only work is not a reply in flight');
  assert.equal(result.current.canAbortSession, true, 'the activity tab Stop must be allowed to act');
});

test('the composer stop ends the held background session instead of pausing only its tasks', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const { result } = renderHook(() => useChatComposerState({
    selectedProject: project,
    selectedSession: session,
    currentSessionId: session.id,
    provider: 'claude',
    permissionMode: 'bypassPermissions',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'bypassPermissions',
    currentProviderModel: 'claude-fable-5-2',
    currentProviderEffort: 'high',
    isLoading: false,
    hasActiveBackgroundTasks: true,
    backgroundTasks: [task],
    canAbortSession: true,
    processingSessions: backgroundOnly,
    tokenBudget: null,
    sendMessage: (payload) => sent.push(payload as Record<string, unknown>),
    stickToBottomAfterSend: () => undefined,
    addMessage: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }));

  act(() => result.current.handleAbortSession());

  expect(sent).toEqual([{ type: 'chat.abort', sessionId: session.id }]);
});

test('the task strip still stops individual tasks by their engine id', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const { result } = renderHook(() => useChatComposerState({
    selectedProject: project,
    selectedSession: session,
    currentSessionId: session.id,
    provider: 'claude',
    permissionMode: 'bypassPermissions',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'bypassPermissions',
    currentProviderModel: 'claude-fable-5-2',
    currentProviderEffort: 'high',
    isLoading: false,
    hasActiveBackgroundTasks: true,
    backgroundTasks: [task],
    canAbortSession: true,
    processingSessions: backgroundOnly,
    tokenBudget: null,
    sendMessage: (payload) => sent.push(payload as Record<string, unknown>),
    stickToBottomAfterSend: () => undefined,
    addMessage: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }));

  act(() => result.current.handleAbortBackgroundTasks());

  expect(sent).toEqual([{ type: 'chat.stop-task', sessionId: session.id, taskId: 'bash-1' }]);
});

/**
 * The strip follows the store live. The hook used to memoize the slot's task
 * list on the (stable) store, so it froze at whatever the slot held when the
 * session was opened: a task finishing in front of the user stayed listed
 * until a reload, and one launched in front of them never showed.
 */
test('the task strip follows background_tasks frames without a reload', async () => {
  const { result } = renderHook(() => {
    const sessionStore = useSessionStore();
    return {
      sessionStore,
      state: useChatSessionState({
        isActive: true, selectedProject: project, selectedSession: session,
        ws: null, sendMessage: () => undefined, resetStreamingState: () => {}, statusCheckSentAtRef: { current: new Map() },
        sessionStore, showThinking: false, processingSessions: new Map(),
      }),
    };
  });
  await waitFor(() => expect(result.current.state.isLoadingSessionMessages).toBe(false));

  const emitTasks = (backgroundTasks: ActiveBackgroundTask[]) => act(() => {
    result.current.sessionStore.applyServerEvent(
      { kind: 'status', sessionId: session.id, text: 'background_tasks', backgroundTasks } as never,
      { provider: 'claude' },
    );
  });

  emitTasks([task]);
  expect(result.current.state.backgroundTasks.map((entry) => entry.id)).toEqual(['toolu_bash']);
  expect(result.current.state.hasActiveBackgroundTasks).toBe(true);

  emitTasks([]);
  expect(result.current.state.backgroundTasks).toEqual([]);
  expect(result.current.state.hasActiveBackgroundTasks).toBe(false);
});
