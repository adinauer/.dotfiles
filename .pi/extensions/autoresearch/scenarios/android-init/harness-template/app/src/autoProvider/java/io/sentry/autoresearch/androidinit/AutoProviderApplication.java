package io.sentry.autoresearch.androidinit;

import android.app.Application;
import android.content.Context;

public final class AutoProviderApplication extends Application {
  @Override
  protected void attachBaseContext(Context base) {
    if (BuildConfig.AUTORESEARCH_ENABLE_BTRACE) {
      super.attachBaseContext(base);
      BtraceSupport.initialize(base);
      StartupTiming.start("auto-provider-cold-start", "autoresearch.auto-provider.app-startup");
      return;
    }

    StartupTiming.start("auto-provider-cold-start", "autoresearch.auto-provider.app-startup");
    super.attachBaseContext(base);
  }

  @Override
  public void onCreate() {
    super.onCreate();
    LoggedInUser.setOnSentryScope();
  }
}
