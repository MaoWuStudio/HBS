// SPDX-License-Identifier: MPL-2.0
/**
 * A provider-observed tool event is an external runtime claim. It may be
 * rendered and persisted in the chat transcript, but it is not an HBS Host
 * execution fact and cannot create Command fact-spine state.
 */
export type ToolExecutionProvenance = 'provider_observed'
