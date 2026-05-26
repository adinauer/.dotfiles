package io.sentry.autoresearch.androidinit;

import android.app.Application;
import android.content.Context;
import android.os.Trace;
import io.sentry.android.core.SentryAndroid;

public final class ManualInitApplication extends Application {
  @Override
  protected void attachBaseContext(Context base) {
    if (BuildConfig.AUTORESEARCH_ENABLE_BTRACE) {
      super.attachBaseContext(base);
      BtraceSupport.initialize(base);
      StartupTiming.start("manual-cold-start", "autoresearch.manual.app-startup");
      return;
    }

    StartupTiming.start("manual-cold-start", "autoresearch.manual.app-startup");
    super.attachBaseContext(base);
  }

  @Override
  public void onCreate() {
    super.onCreate();
    Trace.beginSection("autoresearch.manual.SentryAndroid.init");
    try {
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
    } finally {
      Trace.endSection();
    }
    LoggedInUser.setOnSentryScope();
  }
}
