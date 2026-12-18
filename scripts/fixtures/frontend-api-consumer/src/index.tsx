// SPDX-License-Identifier: MPL-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import {
  HbsFrontendProvider,
  useHbsAppWindow,
  useHbsAppWindowActions,
  useHbsApprovalActionsV1,
  useHbsApprovalsV1,
  useHbsClarificationActionsV1,
  useHbsClarificationsV1,
  useHbsConnection,
  useHbsConnectionActions,
  useHbsConversation,
  useHbsConversationActions,
  useHbsConversationHistoryActionsV1,
  useHbsConversationHistoryV1,
  useHbsFrontendClient,
  useHbsModelActions,
  useHbsModels,
  useHbsSessionActions,
  useHbsSessions,
  useHbsWorkspaceActions,
  useHbsWorkspaceRegistrationActionsV1,
  useHbsWorkspaces,
  type HbsApprovalsCapabilityV1,
  type HbsApprovalView,
  type HbsClarificationAnswerInput,
  type HbsClarificationsCapabilityV1,
  type HbsClarificationView,
  type HbsConversationHistoryCapabilityV1,
  type HbsFrontendClient,
  type HbsFrontendCapabilitiesV1,
  type HbsFrontendResult,
  type HbsModelSourceKind,
  type HbsReadable,
  type HbsWorkspaceRegistrationCapabilityV1,
  type HbsWorkspacesView,
} from '@hongbaoshu/frontend-api/experimental'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function assertIncludes(value: string, expected: string): void {
  assert(value.includes(expected), `Expected rendered output to include ${expected}.`)
}

function readable<T>(snapshot: T): HbsReadable<T> {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  }
}

function ok<T>(value: T): HbsFrontendResult<T> {
  return { ok: true, value }
}

const workspace = Object.freeze({
  id: 'workspace-1',
  name: 'Package consumer',
  path: '/opaque/workspace',
  kind: 'main' as const,
  availability: 'available' as const,
})
const registeredWorkspace = Object.freeze({
  id: 'workspace-2',
  name: 'Registered package workspace',
  path: '/opaque/registered-workspace',
  kind: 'main' as const,
  availability: 'available' as const,
})
let workspaceSnapshot: HbsWorkspacesView = Object.freeze({
  activeWorkspaceId: workspace.id,
  items: Object.freeze([workspace]),
})
const session = Object.freeze({
  id: 'session-1',
  title: 'Tarball session',
  createdAt: 1,
  lastActivityAt: 2,
  messageCount: 1,
  archived: false,
})
const modelSourceKind: HbsModelSourceKind = 'subscription'
const model = Object.freeze({
  id: 'model-1',
  name: 'Package model',
  source: Object.freeze({ id: 'source-1', name: 'Package source', kind: modelSourceKind }),
})
const clarification = Object.freeze({
  id: 'clarification-1',
  sessionId: session.id,
  questions: Object.freeze([Object.freeze({
    id: 'question-1',
    title: 'Direction',
    prompt: 'Which packaged direction should be used?',
    selection: 'single' as const,
    options: Object.freeze([
      Object.freeze({ id: 'option-1', label: 'Public contract' }),
      Object.freeze({ id: 'option-2', label: 'Private implementation' }),
    ]),
    customAnswer: true,
  })]),
}) satisfies HbsClarificationView
const clarificationAnswer = Object.freeze({
  questionId: 'question-1',
  optionIds: Object.freeze(['option-1']),
}) satisfies HbsClarificationAnswerInput
const approval = Object.freeze({
  id: 'approval-1',
  sessionId: session.id,
  phase: 'awaiting',
  appearanceHint: 'permissions',
  title: 'Package approval',
  description: 'Review the permissions offered by the packaged contract.',
  subject: Object.freeze({
    label: 'Command',
    text: 'package-consumer --verify',
    format: 'code',
  }),
  details: Object.freeze([Object.freeze({
    id: 'detail-1',
    label: 'Reason',
    text: 'Verify opaque presentation DTOs.',
    format: 'text',
  })]),
  warnings: Object.freeze(['Only choose an option offered by the HBS Runtime.']),
  checklist: Object.freeze({
    minimumSelected: 1,
    maximumSelected: 1,
    items: Object.freeze([Object.freeze({
      id: 'item-1',
      label: 'Package fixture permission',
      selectedByDefault: true,
    })]),
  }),
  choices: Object.freeze([
    Object.freeze({
      id: 'choice-reject',
      label: 'Reject',
      tone: 'danger',
      selection: 'none',
    }),
    Object.freeze({
      id: 'choice-allow',
      label: 'Allow fixture',
      tone: 'primary',
      selection: 'required',
    }),
  ]),
}) satisfies HbsApprovalView

let restartCalls = 0
let clarificationSubmitCalls = 0
let approvalChooseCalls = 0
let conversationHistoryLoadCalls = 0
let workspaceRegistrationPickCalls = 0
const workspaceActivationIds: string[] = []
const clarificationsV1 = {
  ...readable(Object.freeze({ current: clarification })),
  submit: async (input) => {
    assert(input.clarificationId === clarification.id, 'Clarification submit lost its opaque ID.')
    assert(input.answers[0]?.questionId === clarificationAnswer.questionId, 'Clarification answer was not preserved.')
    clarificationSubmitCalls += 1
    return ok(undefined)
  },
  skip: async (input) => {
    assert(input.clarificationId === clarification.id, 'Clarification skip lost its opaque ID.')
    return ok(undefined)
  },
} satisfies HbsClarificationsCapabilityV1

const approvalsV1 = {
  ...readable(Object.freeze({ current: approval })),
  choose: async (input) => {
    assert(input.approvalId === approval.id, 'Approval choose lost its opaque ID.')
    assert(input.choiceId === 'choice-allow', 'Approval choice was not preserved.')
    assert(input.selectedItemIds?.[0] === 'item-1', 'Approval checklist selection was not preserved.')
    approvalChooseCalls += 1
    return ok(undefined)
  },
} satisfies HbsApprovalsCapabilityV1

const conversationHistoryV1 = {
  ...readable(Object.freeze({
    sessionId: session.id,
    hasEarlier: true,
    loadingEarlier: false,
  })),
  loadEarlier: async (input) => {
    assert(input.sessionId === session.id, 'Conversation history lost its opaque session ID.')
    conversationHistoryLoadCalls += 1
    return ok(undefined)
  },
} satisfies HbsConversationHistoryCapabilityV1

const workspaceRegistrationV1 = {
  pickAndRegister: async (...input: []) => {
    assert(input.length === 0, 'Workspace registration accepted unexpected input.')
    workspaceRegistrationPickCalls += 1
    if (workspaceRegistrationPickCalls === 1) {
      return ok({ status: 'cancelled' as const })
    }
    if (!workspaceSnapshot.items.some((item) => item.id === registeredWorkspace.id)) {
      workspaceSnapshot = Object.freeze({
        activeWorkspaceId: workspaceSnapshot.activeWorkspaceId,
        items: Object.freeze([...workspaceSnapshot.items, registeredWorkspace]),
      })
    }
    return ok({
      status: 'registered' as const,
      workspace: registeredWorkspace,
    })
  },
} satisfies HbsWorkspaceRegistrationCapabilityV1

function createClient(
  capabilities: HbsFrontendCapabilitiesV1 = Object.freeze({}),
): HbsFrontendClient {
  return {
    contractVersion: 1,
    capabilities,
    appWindow: {
      ...readable(Object.freeze({ isMaximized: false, controlsAvailable: true })),
      minimize: async () => ok(undefined),
      toggleMaximized: async () => ok(undefined),
      requestClose: () => {},
    },
    connection: {
      ...readable(Object.freeze({
        status: 'connected' as const,
        reconnectAttempt: 0,
        hostStatus: 'ready' as const,
        canRestartHost: true,
      })),
      reconnect: () => {},
      restartHost: async () => {
        restartCalls += 1
        return ok(undefined)
      },
    },
    workspaces: {
      getSnapshot: () => workspaceSnapshot,
      subscribe: () => () => {},
      activate: async (input) => {
        workspaceActivationIds.push(input.workspaceId)
        const selected = workspaceSnapshot.items.find((item) => item.id === input.workspaceId)
        assert(selected, 'Workspace activation lost its opaque workspace ID.')
        return ok(selected)
      },
    },
    sessions: {
      ...readable(Object.freeze({ activeSessionId: session.id, items: [session] })),
      beginDraft: async () => ok(undefined),
      activate: async () => ok(session),
    },
    conversation: {
      ...readable(Object.freeze({
        sessionId: session.id,
        items: [Object.freeze({
          id: 'message-1',
          role: 'assistant' as const,
          text: 'Rendered from a packaged API.',
          createdAt: 2,
          status: 'settled' as const,
        })],
        activity: 'idle' as const,
      })),
      send: async () => ok({ sessionId: session.id, messageId: 'message-2' }),
      stop: async () => ok(undefined),
    },
    models: {
      ...readable(Object.freeze({ selectedModelId: model.id, items: [model] })),
      select: async () => ok(model),
    },
  }
}

function PackageConsumer() {
  const publicClient = useHbsFrontendClient()
  const appWindow = useHbsAppWindow()
  const connection = useHbsConnection()
  const approvals = useHbsApprovalsV1()
  const clarifications = useHbsClarificationsV1()
  const workspaces = useHbsWorkspaces()
  const sessions = useHbsSessions()
  const conversation = useHbsConversation()
  const conversationHistory = useHbsConversationHistoryV1()
  const models = useHbsModels()
  const windowActions = useHbsAppWindowActions()
  const connectionActions = useHbsConnectionActions()
  const approvalActions = useHbsApprovalActionsV1()
  const clarificationActions = useHbsClarificationActionsV1()
  const workspaceActions = useHbsWorkspaceActions()
  const workspaceRegistrationActions = useHbsWorkspaceRegistrationActionsV1()
  const sessionActions = useHbsSessionActions()
  const conversationActions = useHbsConversationActions()
  const conversationHistoryActions = useHbsConversationHistoryActionsV1()
  const modelActions = useHbsModelActions()
  const actionsAvailable = [
    windowActions.minimize,
    windowActions.toggleMaximized,
    windowActions.requestClose,
    connectionActions.reconnect,
    connectionActions.restartHost,
    workspaceActions.activate,
    sessionActions.beginDraft,
    sessionActions.activate,
    conversationActions.send,
    conversationActions.stop,
    modelActions.select,
  ].every((action) => typeof action === 'function')
  const clarificationAvailable = Boolean(clarifications && clarificationActions)

  return (
    <main
      data-actions={actionsAvailable}
      data-approval-actions={approvalActions ? 'present' : 'absent'}
      data-approval-id={approvals?.current?.id ?? 'none'}
      data-approvals={approvals && approvalActions ? 'present' : 'absent'}
      data-capabilities={Object.keys(publicClient.capabilities).length}
      data-clarification-actions={clarificationActions ? 'present' : 'absent'}
      data-clarification-id={clarifications?.current?.id ?? 'none'}
      data-clarifications={clarificationAvailable ? 'present' : 'absent'}
      data-contract-version={publicClient.contractVersion}
      data-conversation-history={conversationHistory && conversationHistoryActions ? 'present' : 'absent'}
      data-conversation-history-session={conversationHistory?.sessionId ?? 'none'}
      data-controls={appWindow.controlsAvailable}
      data-host={connection.hostStatus}
      data-models={models.items.length}
      data-model-source-kind={models.items[0]?.source.kind ?? 'unknown'}
      data-sessions={sessions.items.length}
      data-state={conversation.activity}
      data-workspaces={workspaces.items.length}
      data-workspace-registration-actions={workspaceRegistrationActions ? 'present' : 'absent'}
    >
      <span>{conversation.items[0]?.text}</span>
      <span>{approvals?.current?.title ?? 'No approval capability.'}</span>
      <span>{clarifications?.current?.questions[0]?.prompt ?? 'No clarification capability.'}</span>
    </main>
  )
}

function render(client: HbsFrontendClient): string {
  return renderToStaticMarkup(
    <HbsFrontendProvider client={client}>
      <PackageConsumer />
    </HbsFrontendProvider>,
  )
}

const resolvedEntry = import.meta.resolve('@hongbaoshu/frontend-api/experimental')
assert(
  resolvedEntry.replaceAll('\\', '/').endsWith(
    '/node_modules/@hongbaoshu/frontend-api/dist/experimental/index.js',
  ),
  `Frontend API resolved outside the extracted tarball: ${resolvedEntry}`,
)

const presentClient = createClient(Object.freeze({
  clarificationsV1,
  approvalsV1,
  conversationHistoryV1,
  workspaceRegistrationV1,
}))
const presentHtml = render(presentClient)
assertIncludes(presentHtml, 'data-contract-version="1"')
assertIncludes(presentHtml, 'data-capabilities="4"')
assertIncludes(presentHtml, 'data-actions="true"')
assertIncludes(presentHtml, 'data-approvals="present"')
assertIncludes(presentHtml, 'data-approval-actions="present"')
assertIncludes(presentHtml, 'data-approval-id="approval-1"')
assertIncludes(presentHtml, 'data-clarifications="present"')
assertIncludes(presentHtml, 'data-clarification-actions="present"')
assertIncludes(presentHtml, 'data-clarification-id="clarification-1"')
assertIncludes(presentHtml, 'data-conversation-history="present"')
assertIncludes(presentHtml, 'data-conversation-history-session="session-1"')
assertIncludes(presentHtml, 'data-workspace-registration-actions="present"')
assertIncludes(presentHtml, 'data-model-source-kind="subscription"')
assertIncludes(presentHtml, 'Rendered from a packaged API.')
assertIncludes(presentHtml, 'Package approval')
assertIncludes(presentHtml, 'Which packaged direction should be used?')

const absentHtml = render(createClient())
assertIncludes(absentHtml, 'data-capabilities="0"')
assertIncludes(absentHtml, 'data-approvals="absent"')
assertIncludes(absentHtml, 'data-approval-actions="absent"')
assertIncludes(absentHtml, 'data-approval-id="none"')
assertIncludes(absentHtml, 'data-clarifications="absent"')
assertIncludes(absentHtml, 'data-clarification-actions="absent"')
assertIncludes(absentHtml, 'data-clarification-id="none"')
assertIncludes(absentHtml, 'data-conversation-history="absent"')
assertIncludes(absentHtml, 'data-conversation-history-session="none"')
assertIncludes(absentHtml, 'data-workspace-registration-actions="absent"')
assertIncludes(absentHtml, 'No approval capability.')
assertIncludes(absentHtml, 'No clarification capability.')

const approvalOnlyHtml = render(createClient(Object.freeze({ approvalsV1 })))
assertIncludes(approvalOnlyHtml, 'data-capabilities="1"')
assertIncludes(approvalOnlyHtml, 'data-approvals="present"')
assertIncludes(approvalOnlyHtml, 'data-clarifications="absent"')

const clarificationOnlyHtml = render(createClient(Object.freeze({ clarificationsV1 })))
assertIncludes(clarificationOnlyHtml, 'data-capabilities="1"')
assertIncludes(clarificationOnlyHtml, 'data-approvals="absent"')
assertIncludes(clarificationOnlyHtml, 'data-clarifications="present"')

const workspaceRegistrationOnlyHtml = render(createClient(Object.freeze({ workspaceRegistrationV1 })))
assertIncludes(workspaceRegistrationOnlyHtml, 'data-capabilities="1"')
assertIncludes(workspaceRegistrationOnlyHtml, 'data-approvals="absent"')
assertIncludes(workspaceRegistrationOnlyHtml, 'data-clarifications="absent"')
assertIncludes(workspaceRegistrationOnlyHtml, 'data-workspace-registration-actions="present"')

const conversationHistoryOnlyHtml = render(createClient(Object.freeze({ conversationHistoryV1 })))
assertIncludes(conversationHistoryOnlyHtml, 'data-capabilities="1"')
assertIncludes(conversationHistoryOnlyHtml, 'data-conversation-history="present"')

const restartResult = await presentClient.connection.restartHost()
assert(restartResult.ok, 'Packaged connection action failed.')
assert(restartCalls === 1, 'Packaged connection action was not invoked exactly once.')
const clarificationResult = await clarificationsV1.submit({
  clarificationId: clarification.id,
  answers: [clarificationAnswer],
})
assert(clarificationResult.ok, 'Packaged clarification action failed.')
assert(clarificationSubmitCalls === 1, 'Packaged clarification action was not invoked exactly once.')
const approvalResult = await approvalsV1.choose({
  approvalId: approval.id,
  choiceId: 'choice-allow',
  selectedItemIds: ['item-1'],
})
assert(approvalResult.ok, 'Packaged approval action failed.')
assert(approvalChooseCalls === 1, 'Packaged approval action was not invoked exactly once.')
const conversationHistoryResult = await conversationHistoryV1.loadEarlier({
  sessionId: session.id,
})
assert(conversationHistoryResult.ok, 'Packaged conversation history action failed.')
assert(
  conversationHistoryLoadCalls === 1,
  'Packaged conversation history action was not invoked exactly once.',
)
const workspaceRegistrationAcceptsNoInput:
  Parameters<HbsWorkspaceRegistrationCapabilityV1['pickAndRegister']>['length'] extends 0
    ? true
    : false = true
assert(workspaceRegistrationAcceptsNoInput, 'Workspace registration unexpectedly accepts input.')
const cancelledRegistrationResult = await workspaceRegistrationV1.pickAndRegister()
assert(cancelledRegistrationResult.ok, 'Packaged workspace registration cancellation failed.')
assert(cancelledRegistrationResult.value.status === 'cancelled', 'Workspace registration did not preserve cancellation.')
assert(
  !presentClient.workspaces.getSnapshot().items.some((item) => item.id === registeredWorkspace.id),
  'Cancelled workspace registration mutated the required workspace snapshot.',
)
const registeredWorkspaceResult = await workspaceRegistrationV1.pickAndRegister()
assert(registeredWorkspaceResult.ok, 'Packaged workspace registration failed.')
assert(registeredWorkspaceResult.value.status === 'registered', 'Workspace registration did not return the registered outcome.')
assert(
  registeredWorkspaceResult.value.status === 'registered'
    && registeredWorkspaceResult.value.workspace.id === registeredWorkspace.id,
  'Workspace registration did not return the public workspace projection.',
)
assert(
  presentClient.workspaces.getSnapshot().items.some((item) => item.id === registeredWorkspace.id),
  'Registered workspace was not visible in the required snapshot before resolution.',
)
assert(
  presentClient.workspaces.getSnapshot().activeWorkspaceId === workspace.id,
  'Workspace registration unexpectedly activated the registered workspace.',
)
assert(workspaceRegistrationPickCalls === 2, 'Packaged workspace registration was not invoked exactly twice.')
const defaultWorkspaceActivation = await presentClient.workspaces.activate({
  workspaceId: workspace.id,
})
assert(defaultWorkspaceActivation.ok, 'Workspace activation failed.')
assert(
  workspaceActivationIds.join(',') === workspace.id,
  'Workspace activation lost its opaque identifier in the packaged contract.',
)
console.log('Packaged frontend API React SSR consumer passed with independently optional v1 capabilities.')
