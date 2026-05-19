package io.sentry.autoresearch.androidinit;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;

public final class MainActivity extends Activity {
  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    Log.i("Autoresearch", "AUTORESEARCH_ACTIVITY_CREATED variant=" + BuildConfig.AUTORESEARCH_VARIANT);
  }
}
