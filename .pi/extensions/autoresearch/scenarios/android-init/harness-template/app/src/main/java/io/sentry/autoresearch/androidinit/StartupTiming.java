package io.sentry.autoresearch.androidinit;

import android.os.SystemClock;
import android.os.Trace;
import android.util.Log;
import java.util.concurrent.atomic.AtomicBoolean;

final class StartupTiming {
  private static final String METRIC_NAME = "attachBaseContext to first pre-draw";
  private static final AtomicBoolean finished = new AtomicBoolean(false);

  private static long startNs;
  private static String variant = "unknown";

  private StartupTiming() {}

  static void start(String variantId, String traceSectionName) {
    variant = variantId;
    startNs = SystemClock.elapsedRealtimeNanos();
    finished.set(false);
    Trace.beginSection(traceSectionName);
  }

  static void finishAtFirstPreDraw() {
    if (startNs == 0L || !finished.compareAndSet(false, true)) {
      return;
    }

    long durationNs = SystemClock.elapsedRealtimeNanos() - startNs;
    Trace.endSection();
    Log.i(
        "Autoresearch",
        "AUTORESEARCH_RESULT_JSON={\"variant\":\""
            + variant
            + "\",\"metricName\":\""
            + METRIC_NAME
            + "\",\"durationMs\":"
            + (durationNs / 1000000.0d)
            + "}");
  }
}
