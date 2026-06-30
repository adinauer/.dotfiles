package autoresearch;

import com.sun.management.OperatingSystemMXBean;
import io.sentry.ISpan;
import io.sentry.ITransaction;
import io.sentry.Sentry;
import io.sentry.SentryLevel;
import io.sentry.SpanStatus;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

public final class BenchmarkMain {
  private static final int EVENTS_PER_SAMPLE = 6;
  private static final int LOGS_PER_SAMPLE = 12;
  private static final long FLUSH_TIMEOUT_MS = 10_000L;
  private static final long DEFAULT_QUIESCE_MS = 1_000L;

  private static final class Sample {
    long allocatedBytes;
    long gcCount;
    long gcTimeMs;
    double cpuTimeMs;
    double wallTimeMs;
  }

  public static void main(String[] args) throws Exception {
    int samples = Integer.parseInt(System.getProperty("autoresearch.samples", "30"));
    int warmups = Integer.parseInt(System.getProperty("autoresearch.warmups", "10"));
    int port = Integer.parseInt(System.getProperty("autoresearch.relay.port", "0"));
    long quiesceMs = Long.parseLong(System.getProperty("autoresearch.quiesce.ms", String.valueOf(DEFAULT_QUIESCE_MS)));
    boolean performanceEnabled = Boolean.parseBoolean(System.getProperty("autoresearch.performance.enabled", "true"));
    if (port <= 0) throw new IllegalArgumentException("autoresearch.relay.port is required");

    enableAllocationCounters();

    for (int i = 0; i < warmups; i++) {
      runMeasuredWorkload(port, -1 - i, performanceEnabled, quiesceMs);
      System.gc();
      Thread.sleep(quiesceMs);
    }

    List<Sample> results = new ArrayList<Sample>();
    for (int i = 0; i < samples; i++) {
      System.gc();
      Thread.sleep(quiesceMs);
      results.add(runMeasuredWorkload(port, i, performanceEnabled, quiesceMs));
    }

    System.out.println("AUTORESEARCH_RESULT_JSON=" + toJson(results));
  }

  private static Sample runMeasuredWorkload(int port, int iteration, boolean performanceEnabled, long quiesceMs) throws InterruptedException {
    Sample before = snapshot();
    long startWall = System.nanoTime();

    Sentry.init(options -> {
      options.setDsn("http://public:secret@127.0.0.1:" + port + "/1");
      options.setDebug(false);
      options.setEnableExternalConfiguration(false);
      if (performanceEnabled) {
        options.setTracesSampleRate(1.0);
      }
      options.getLogs().setEnabled(true);
      options.setRelease("autoresearch@" + iteration);
      options.setEnvironment("benchmark");
      options.setMaxBreadcrumbs(100);
    });

    ITransaction tx = Sentry.startTransaction("autoresearch.transaction", "benchmark");

    ISpan breadcrumbsSpan = tx.startChild("autoresearch.breadcrumbs", "breadcrumbs and scope data");
    for (int i = 0; i < 30; i++) {
      Sentry.addBreadcrumb("breadcrumb-" + iteration + "-" + i, "autoresearch");
      Sentry.setTag("tag" + (i % 5), "value-" + iteration + "-" + i);
      Sentry.setExtra("extra" + (i % 5), "payload-" + iteration + "-" + i);
    }
    breadcrumbsSpan.finish(SpanStatus.OK);

    ISpan eventsSpan = tx.startChild("autoresearch.events", "messages and exceptions");
    for (int i = 0; i < EVENTS_PER_SAMPLE; i++) {
      Sentry.captureMessage("autoresearch message " + iteration + " / " + i, SentryLevel.INFO);
      Sentry.captureException(new IllegalStateException("autoresearch exception " + iteration + " / " + i));
    }
    eventsSpan.finish(SpanStatus.OK);

    ISpan childWorkSpan = tx.startChild("autoresearch.child-work", "nested child spans");
    for (int i = 0; i < 8; i++) {
      ISpan span = childWorkSpan.startChild("autoresearch.child", "child " + i);
      Sentry.captureMessage("span message " + iteration + " / " + i, SentryLevel.WARNING);
      span.finish(SpanStatus.OK);
    }
    childWorkSpan.finish(SpanStatus.OK);

    ISpan logsSpan = tx.startChild("autoresearch.logs", "structured logs");
    for (int i = 0; i < LOGS_PER_SAMPLE; i++) {
      Sentry.logger().info("autoresearch log %s %s", String.valueOf(iteration), String.valueOf(i));
    }
    logsSpan.finish(SpanStatus.OK);

    tx.finish(SpanStatus.OK);

    Sentry.flush(FLUSH_TIMEOUT_MS);
    Sample after = snapshot();
    long endWall = System.nanoTime();
    Sentry.close();
    Thread.sleep(quiesceMs);

    Sample result = new Sample();
    result.allocatedBytes = Math.max(0L, after.allocatedBytes - before.allocatedBytes);
    result.gcCount = Math.max(0L, after.gcCount - before.gcCount);
    result.gcTimeMs = Math.max(0L, after.gcTimeMs - before.gcTimeMs);
    result.cpuTimeMs = Math.max(0.0d, after.cpuTimeMs - before.cpuTimeMs);
    result.wallTimeMs = (endWall - startWall) / 1_000_000.0d;
    return result;
  }

  private static void enableAllocationCounters() {
    java.lang.management.ThreadMXBean bean = ManagementFactory.getThreadMXBean();
    if (bean instanceof com.sun.management.ThreadMXBean) {
      com.sun.management.ThreadMXBean sunBean = (com.sun.management.ThreadMXBean) bean;
      if (sunBean.isThreadAllocatedMemorySupported() && !sunBean.isThreadAllocatedMemoryEnabled()) {
        sunBean.setThreadAllocatedMemoryEnabled(true);
      }
    }
  }

  private static Sample snapshot() {
    Sample s = new Sample();

    java.lang.management.ThreadMXBean threadBean = ManagementFactory.getThreadMXBean();
    if (threadBean instanceof com.sun.management.ThreadMXBean) {
      com.sun.management.ThreadMXBean sunThreadBean = (com.sun.management.ThreadMXBean) threadBean;
      if (sunThreadBean.isThreadAllocatedMemorySupported()) {
        long allocated = 0L;
        long[] threadIds = threadBean.getAllThreadIds();
        long[] threadAllocations = sunThreadBean.getThreadAllocatedBytes(threadIds);
        for (long value : threadAllocations) {
          if (value > 0L) allocated += value;
        }
        s.allocatedBytes = allocated;
      }
    }

    long gcCount = 0L;
    long gcTimeMs = 0L;
    for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
      long count = gc.getCollectionCount();
      long time = gc.getCollectionTime();
      if (count > 0) gcCount += count;
      if (time > 0) gcTimeMs += time;
    }
    s.gcCount = gcCount;
    s.gcTimeMs = gcTimeMs;

    java.lang.management.OperatingSystemMXBean osBean = ManagementFactory.getOperatingSystemMXBean();
    if (osBean instanceof OperatingSystemMXBean) {
      long cpuNanos = ((OperatingSystemMXBean) osBean).getProcessCpuTime();
      s.cpuTimeMs = cpuNanos <= 0 ? 0.0d : cpuNanos / 1_000_000.0d;
    }
    return s;
  }

  private static String toJson(List<Sample> samples) {
    StringBuilder out = new StringBuilder();
    out.append("{\"samples\":[");
    for (int i = 0; i < samples.size(); i++) {
      if (i > 0) out.append(',');
      appendSample(out, samples.get(i));
    }
    out.append("],\"median\":");
    appendSample(out, median(samples));
    out.append('}');
    return out.toString();
  }

  private static void appendSample(StringBuilder out, Sample s) {
    out.append('{')
      .append("\"allocatedBytes\":").append(s.allocatedBytes).append(',')
      .append("\"gcCount\":").append(s.gcCount).append(',')
      .append("\"gcTimeMs\":").append(s.gcTimeMs).append(',')
      .append("\"cpuTimeMs\":").append(String.format(Locale.ROOT, "%.3f", s.cpuTimeMs)).append(',')
      .append("\"wallTimeMs\":").append(String.format(Locale.ROOT, "%.3f", s.wallTimeMs))
      .append('}');
  }

  private static Sample median(List<Sample> samples) {
    Sample out = new Sample();
    out.allocatedBytes = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.allocatedBytes; } }));
    out.gcCount = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.gcCount; } }));
    out.gcTimeMs = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.gcTimeMs; } }));
    out.cpuTimeMs = medianDouble(samples, new DoubleGetter() { @Override public double get(Sample s) { return s.cpuTimeMs; } });
    out.wallTimeMs = medianDouble(samples, new DoubleGetter() { @Override public double get(Sample s) { return s.wallTimeMs; } });
    return out;
  }

  private interface LongGetter { long get(Sample s); }
  private interface DoubleGetter { double get(Sample s); }

  private static double medianLong(List<Sample> samples, final LongGetter getter) {
    List<Long> values = new ArrayList<Long>();
    for (Sample s : samples) values.add(getter.get(s));
    Collections.sort(values);
    int mid = values.size() / 2;
    return values.size() % 2 == 1 ? values.get(mid) : (values.get(mid - 1) + values.get(mid)) / 2.0d;
  }

  private static double medianDouble(List<Sample> samples, final DoubleGetter getter) {
    List<Double> values = new ArrayList<Double>();
    for (Sample s : samples) values.add(getter.get(s));
    Collections.sort(values);
    int mid = values.size() / 2;
    return values.size() % 2 == 1 ? values.get(mid) : (values.get(mid - 1) + values.get(mid)) / 2.0d;
  }
}
