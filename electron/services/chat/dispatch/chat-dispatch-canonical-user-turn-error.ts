// SPDX-License-Identifier: MPL-2.0
import { CanonicalUserTurnAdmissionError } from '../../persistence/database/canonical-user-turn-admission'

export function describeCanonicalUserTurnAdmissionFailure(error: unknown):
  | readonly [
      'chat_session_dispatch_replay_diverged' | 'chat_dispatch_invalid_request',
      string,
    ]
  | undefined {
  if (!(error instanceof CanonicalUserTurnAdmissionError)) return undefined
  return error.code === 'chat_user_turn_replay_diverged'
    ? Object.freeze([
        'chat_session_dispatch_replay_diverged',
        'A repeated user-message identifier carried different canonical content.',
      ] as const)
    : Object.freeze([
        'chat_dispatch_invalid_request',
        'The canonical user turn is no longer admissible for this session.',
      ] as const)
}
