-- Optional ad-hoc Perfetto queries for inspected traces.
-- The runner scores Perfetto android_startups durations for the variant package.
-- Every scored trace must also contain post-start first captured event guard sections:
--   autoresearch.manual.first-capture.capture-exception
--   autoresearch.manual.first-capture.executor-submit-marker
--   autoresearch.manual.first-capture.executor-task
--   autoresearch.auto-provider.first-capture.capture-exception
--   autoresearch.auto-provider.first-capture.executor-submit-marker
--   autoresearch.auto-provider.first-capture.executor-task
-- The harness also records diagnostic trace sections:
--   autoresearch.manual.app-startup
--   autoresearch.auto-provider.app-startup
--   autoresearch.manual.SentryAndroid.init
include perfetto module android.startup.startups;

select
  startup_id,
  package,
  startup_type,
  dur / 1000000.0 as duration_ms
from android_startups
order by ts;

select
  name,
  dur / 1000000.0 as duration_ms
from slice
where name like 'autoresearch.%'
order by ts;

with executor_submit_marker as (
  select name, ts
  from slice
  where name like 'autoresearch.%.first-capture.executor-submit-marker'
), executor_task as (
  select name, ts
  from slice
  where name like 'autoresearch.%.first-capture.executor-task'
)
select
  executor_task.name,
  (executor_task.ts - executor_submit_marker.ts) / 1000000.0 as executor_after_capture_delay_ms
from executor_submit_marker join executor_task on true
where executor_task.ts >= executor_submit_marker.ts;
