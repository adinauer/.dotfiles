-- Optional ad-hoc Perfetto queries for inspected traces.
-- The runner scores Perfetto android_startups durations for the variant package.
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
