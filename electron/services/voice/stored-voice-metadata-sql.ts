// SPDX-License-Identifier: MPL-2.0
// Earlier stores used a top-level or hbs-prefixed envelope.
export function storedVoiceFieldSql(field: string) {
  const paths = ['$.', '$.harnessCoreMessageV1.metadata.', '$.hbsHarnessCoreMessageV1.metadata.']
  return "CASE WHEN json_valid(messages.metadata) THEN COALESCE(" +
    paths.map(path => "json_extract(messages.metadata,'" + path + field + "')").join(',') + ') END'
}
export const STORED_CALL_ID_SQL = storedVoiceFieldSql('hbsLiveVoiceCallTurnV1.callId')
export const HIDDEN_DELEGATION_SQL = `COALESCE(${storedVoiceFieldSql('hbsVoiceDelegatedTurnV1.schemaVersion')},0)=1 AND COALESCE(${storedVoiceFieldSql('hbsVoiceDelegatedTurnV1.internal')},0)=1 AND
  (role='user' OR COALESCE(${storedVoiceFieldSql('hbsVoiceDelegatedTurnV1.deliverToChat')},0)=0)`
