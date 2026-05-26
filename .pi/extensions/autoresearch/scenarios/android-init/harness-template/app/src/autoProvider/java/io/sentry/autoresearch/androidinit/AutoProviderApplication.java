package io.sentry.autoresearch.androidinit;

import android.app.Application;
import android.content.Context;
import android.os.SystemClock;
import android.os.Trace;
import android.util.Log;
import io.sentry.Sentry;

public final class AutoProviderApplication extends Application {
  private long attachBaseContextNs;

  @Override
  protected void attachBaseContext(Context base) {
    if (BuildConfig.AUTORESEARCH_ENABLE_BTRACE) {
      super.attachBaseContext(base);
      BtraceSupport.initialize(base);
      attachBaseContextNs = SystemClock.elapsedRealtimeNanos();
      Trace.beginSection("autoresearch.auto-provider.init-path");
      return;
    }

    attachBaseContextNs = SystemClock.elapsedRealtimeNanos();
    Trace.beginSection("autoresearch.auto-provider.init-path");
    super.attachBaseContext(base);
  }

  @Override
  public void onCreate() {
    super.onCreate();
    long durationNs = SystemClock.elapsedRealtimeNanos() - attachBaseContextNs;
    Trace.endSection();
    Log.i("Autoresearch", "AUTORESEARCH_RESULT_JSON={\"variant\":\"auto-provider-cold-start\",\"metricName\":\"provider/init-path duration\",\"durationMs\":" + (durationNs / 1000000.0d) + "}");
    Sentry.close();
  }
}
