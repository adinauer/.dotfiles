package io.sentry.autoresearch.androidinit;

import android.content.Context;
import android.util.Log;
import java.lang.reflect.Method;

final class BtraceSupport {
  private BtraceSupport() {}

  static void initialize(Context context) {
    if (!BuildConfig.AUTORESEARCH_ENABLE_BTRACE) {
      return;
    }
    try {
      Class<?> rheaTrace = Class.forName("com.bytedance.rheatrace.RheaTrace3");
      Method init = rheaTrace.getMethod("init", Context.class);
      init.invoke(null, context);
      Log.i("Autoresearch", "AUTORESEARCH_BTRACE_INITIALIZED");
    } catch (Throwable throwable) {
      Log.e("Autoresearch", "AUTORESEARCH_BTRACE_INIT_FAILED", throwable);
    }
  }
}
