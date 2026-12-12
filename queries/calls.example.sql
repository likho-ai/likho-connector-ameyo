-- The calls the schedule takes, oldest first, after the cursor.
--   $1 = the cursor's call_time text, at full precision ('' the first time)
--   $2 = how many at most
--   $3 = the cursor's call_id ('' when not known: every call at $1 was taken)
-- The cursor is (call_time, call_id) and the order is the same, so calls of the same second are
-- not lost when a batch ends among them. call_time is returned to the microsecond for the same
-- reason. call_id is compared as text (COALESCE: a row with no call_id is still found).
-- Returns the columns src/dialer.ts documents (crt_object_id is required; the rest optional;
-- any other column becomes an attribute of the recording). This file is an example against a
-- made-up table; the real one is queries/calls.local.sql (ignored by git), named in
-- CALLS_QUERY_FILE, with the company's table and campaign names.
SELECT
  crt_object_id,
  call_id,
  to_char(call_time, 'YYYY-MM-DD HH24:MI:SS.US') AS call_time,
  campaign_name                                   AS campaign,
  agent_id                                        AS agent,
  disposition                                     AS disposition,
  talk_time_seconds                               AS talk_seconds,
  customer_phone                                  AS phone
FROM calls
WHERE (calls.call_time, COALESCE(calls.call_id::text, ''))
        > (CASE WHEN $1 = '' THEN '-infinity'::timestamp ELSE $1::timestamp END, $3::text)
  AND crt_object_id IS NOT NULL
  AND status = 'connected'
ORDER BY calls.call_time, COALESCE(calls.call_id::text, '')
LIMIT $2;
