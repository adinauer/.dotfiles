package io.sentry.autoresearch.androidinit;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.os.Trace;
import android.util.Log;
import io.sentry.Sentry;
import io.sentry.protocol.SentryId;
import java.util.concurrent.RejectedExecutionException;

public final class FirstCaptureGuardReceiver extends BroadcastReceiver {
  private static final String METRIC_NAME = "post-start first capture guard";

  @Override
  public void onReceive(Context context, Intent intent) {
    String tracePrefix = tracePrefix();
    long captureStartNs = SystemClock.elapsedRealtimeNanos();
    SentryId eventId = SentryId.EMPTY_ID;

    Trace.beginSection(tracePrefix + ".first-capture.capture-exception");
    try {
      eventId = Sentry.captureException(new RuntimeException("Autoresearch first capture guard"));
    } finally {
      Trace.endSection();
    }

    long captureEndNs = SystemClock.elapsedRealtimeNanos();
    final SentryId capturedEventId = eventId;
    Trace.beginSection(tracePrefix + ".first-capture.executor-submit-marker");
    Trace.endSection();

    try {
      Sentry.getCurrentScopes()
          .getOptions()
          .getExecutorService()
          .submit(
              () -> {
                long executorRunNs = SystemClock.elapsedRealtimeNanos();
                Trace.beginSection(tracePrefix + ".first-capture.executor-task");
                Trace.endSection();
                Log.i(
                    "Autoresearch",
                    "AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON={\"variant\":\""
                        + BuildConfig.AUTORESEARCH_VARIANT
                        + "\",\"metricName\":\""
                        + METRIC_NAME
                        + "\",\"eventId\":\""
                        + capturedEventId
                        + "\",\"captureExceptionMs\":"
                        + ((captureEndNs - captureStartNs) / 1000000.0d)
                        + ",\"executorAfterCaptureDelayMs\":"
                        + ((executorRunNs - captureEndNs) / 1000000.0d)
                        + "}");
              });
    } catch (RejectedExecutionException e) {
      Log.e("Autoresearch", "AUTORESEARCH_FIRST_CAPTURE_ERROR variant=" + BuildConfig.AUTORESEARCH_VARIANT, e);
    }
  }

  private static String tracePrefix() {
    if ("manual-cold-start".equals(BuildConfig.AUTORESEARCH_VARIANT)) {
      return "autoresearch.manual";
    }
    return "autoresearch.auto-provider";
  }
}
