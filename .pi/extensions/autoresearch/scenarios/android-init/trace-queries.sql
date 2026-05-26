-- Optional ad-hoc Perfetto queries for inspected traces.
-- The runner records outer startup trace sections named:
--   autoresearch.manual.app-startup
--   autoresearch.auto-provider.app-startup
-- Manual init also records the diagnostic nested section:
--   autoresearch.manual.SentryAndroid.init
select
  name,
  dur / 1000000.0 as duration_ms
from slice
where name like 'autoresearch.%'
order by ts;
