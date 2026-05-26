package io.sentry.autoresearch.androidinit;

import android.app.Application;
import android.content.Context;
import android.os.SystemClock;
import android.os.Trace;
import android.util.Log;
import io.sentry.Sentry;
import io.sentry.android.core.SentryAndroid;

public final class ManualInitApplication extends Application {
  @Override
  protected void attachBaseContext(Context base) {
    super.attachBaseContext(base);
    BtraceSupport.initialize(base);
  }

  @Override
  public void onCreate() {
    super.onCreate();
    Trace.beginSection("autoresearch.manual.SentryAndroid.init");
    long startNs = SystemClock.elapsedRealtimeNanos();
    SentryAndroid.init(this, options -> {
      options.setDsn(BuildConfig.AUTORESEARCH_DSN);
      options.setDebug(false);
      options.setEnableExternalConfiguration(false);
      options.setTracesSampleRate(1.0);
      options.setEnableUserInteractionTracing(true);
      options.setAttachScreenshot(true);
      options.setAttachViewHierarchy(true);
      options.getSessionReplay().setSessionSampleRate(1.0);
      options.getSessionReplay().setOnErrorSampleRate(1.0);
      options.getLogs().setEnabled(true);
      options.setTombstoneEnabled(true);
      options.setProfilesSampleRate(1.0);
      options.setEnableAppStartProfiling(true);
    });
    long durationNs = SystemClock.elapsedRealtimeNanos() - startNs;
    Trace.endSection();
    Log.i("Autoresearch", "AUTORESEARCH_RESULT_JSON={\"variant\":\"manual-cold-start\",\"metricName\":\"main-thread SentryAndroid.init duration\",\"durationMs\":" + (durationNs / 1000000.0d) + "}");
    Sentry.close();
  }
}
