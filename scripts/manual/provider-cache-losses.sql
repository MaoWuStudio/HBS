-- Read-only report on completed HBS turns, ordered by measured previous input not covered by cache reads.
-- Optional SQLite bindings: :since_ms (inclusive), :until_ms (exclusive), :session_id.
-- The default scope is main sessions. An explicit session ID also permits inspecting a child.
WITH samples AS (
  SELECT t.session_id, t.turn_id, r.value AS request,
         r.value ->> '$.requestSequence' AS seq, r.value ->> '$.provider' AS provider,
         r.value ->> '$.model' AS model, r.value ->> '$.startedAt' AS started_ms,
         r.value ->> '$.inputTokens' AS input_tokens, r.value ->> '$.cacheReadInputTokens' AS cached_tokens,
         r.value -> '$.cacheAttribution' AS attribution
  FROM hbs_harness_core_turns AS t
  JOIN messages AS m ON m.session_id = t.session_id AND m.id = t.assistant_message_id
  JOIN sessions AS s ON s.id = t.session_id
  JOIN json_each(CASE WHEN json_valid(m.metadata) THEN m.metadata END,
    '$.harnessCoreMessageV1.metadata.hbsProviderMessageMetadataV1.metadata.providerUsage.requests') AS r
  WHERE t.status = 'completed' AND r.type = 'object'
    AND CASE WHEN :session_id IS NOT NULL THEN t.session_id = :session_id
             ELSE json_type(CASE WHEN json_valid(s.metadata) THEN s.metadata END, '$.hbsAgentTask') IS NOT 'object' END
), adjacent AS (
  SELECT *, lag(seq) OVER w AS prev_seq, lag(provider) OVER w AS prev_provider, lag(model) OVER w AS prev_model,
         lag(input_tokens) OVER w AS prev_input, lag(started_ms) OVER w AS prev_started,
         lag(attribution ->> '$.wireOptionsHash') OVER w AS prev_options,
         lag(attribution ->> '$.promptCacheKeyHash') OVER w AS prev_cache_key
  FROM samples WINDOW w AS (PARTITION BY session_id, turn_id ORDER BY seq)
), comparable AS (
  SELECT *, CASE WHEN seq = prev_seq + 1 AND provider = prev_provider AND model = prev_model
                      AND request ->> '$.requestKind' = 'continuation' AND NOT coalesce(request ->> '$.afterCompaction', 0)
                      AND started_ms >= prev_started AND prev_input >= 0
                 THEN 1 ELSE 0 END AS adjacent_continuation
  FROM adjacent
), measured AS (
  SELECT *, CASE WHEN json_type(attribution, '$.previousRouteInputTokens') = 'integer' THEN 'wire_route'
                 WHEN adjacent_continuation AND json_type(attribution, '$.previousWireRequestObserved') IS NULL
                      THEN 'same_turn_provider_model' END AS comparison
  FROM comparable
), evidence AS (
SELECT session_id, turn_id, seq, started_ms, provider, model, request ->> '$.requestKind' AS request_kind,
       request ->> '$.afterCompaction' AS after_compaction, input_tokens, cached_tokens, comparison,
       attribution ->> '$.reasoningTierChange.from' AS previous_reasoning_tier,
       attribution ->> '$.reasoningTierChange.to' AS new_reasoning_tier,
       attribution ->> '$.reasoningTierChange.previousCacheReadInputTokens' AS before_switch_cached_tokens,
       attribution ->> '$.reasoningTierChange.previousCacheMeasuredInputTokens' AS before_switch_measured_input,
       coalesce(request ->> '$.cacheMeasuredInputTokens', input_tokens) AS measured_input_tokens,
       CASE comparison WHEN 'wire_route' THEN attribution ->> '$.previousRouteInputTokens'
                       WHEN 'same_turn_provider_model' THEN prev_input END AS previous_input_tokens,
       coalesce(attribution ->> '$.previousRouteRequestIntervalMs',
                CASE WHEN comparison = 'same_turn_provider_model' THEN started_ms - prev_started END) AS interval_ms,
       CASE comparison WHEN 'wire_route' THEN attribution ->> '$.unreusedPreviousInputTokens'
                       WHEN 'same_turn_provider_model' THEN
                         CASE WHEN cached_tokens BETWEEN 0 AND input_tokens THEN max(0, prev_input - cached_tokens) END END AS unreused_previous_tokens,
       attribution ->> '$.firstDifferentSection' AS first_different_section,
       attribution ->> '$.messagePrefixStatus' AS message_prefix_status,
       attribution ->> '$.changedWireOptionKeys' AS changed_wire_option_keys,
       coalesce(attribution ->> '$.wireOptionsChanged', CASE WHEN comparison = 'same_turn_provider_model'
         THEN prev_options <> (attribution ->> '$.wireOptionsHash') END) AS wire_options_changed,
       coalesce(attribution ->> '$.promptCacheKeyChanged', CASE WHEN comparison = 'same_turn_provider_model'
         THEN prev_cache_key <> (attribution ->> '$.promptCacheKeyHash') END) AS prompt_cache_key_changed,
       attribution ->> '$.websocket.mode' AS websocket_mode, attribution ->> '$.websocket.reason' AS websocket_reason
FROM measured
WHERE (:since_ms IS NULL OR started_ms >= :since_ms) AND (:until_ms IS NULL OR started_ms < :until_ms)
)
SELECT *, CASE WHEN previous_input_tokens > 0 THEN 1.0 - 1.0 * unreused_previous_tokens / previous_input_tokens END AS previous_input_retention,
  CASE
  WHEN cached_tokens IS NULL THEN 'cache_read_unknown'
  WHEN after_compaction THEN 'after_compaction'
  WHEN comparison IS NULL AND request_kind = 'session_start' THEN 'session_start'
  WHEN unreused_previous_tokens = 0 THEN 'previous_input_covered'
  WHEN first_different_section IN ('tools', 'system') THEN first_different_section || '_changed'
  WHEN message_prefix_status = 'rewritten' THEN 'history_rewritten'
  WHEN prompt_cache_key_changed THEN 'cache_key_changed'
  WHEN wire_options_changed THEN 'wire_options_changed'
  WHEN message_prefix_status = 'append_only' AND wire_options_changed = 0 AND prompt_cache_key_changed = 0 THEN 'append_only_with_stable_options'
  ELSE 'insufficient_evidence' END AS observation
FROM evidence
ORDER BY unreused_previous_tokens DESC NULLS LAST, started_ms, session_id, turn_id, seq;
