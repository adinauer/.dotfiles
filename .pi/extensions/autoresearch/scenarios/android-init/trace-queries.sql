-- Optional ad-hoc Perfetto queries for inspected traces.
-- The runner records harness trace sections named:
--   autoresearch.manual.SentryAndroid.init
--   autoresearch.auto-provider.init-path
select
  name,
  dur / 1000000.0 as duration_ms
from slice
where name like 'autoresearch.%'
order by ts;
