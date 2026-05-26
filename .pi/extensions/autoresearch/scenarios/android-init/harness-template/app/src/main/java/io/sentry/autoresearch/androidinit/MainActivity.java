package io.sentry.autoresearch.androidinit;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.view.ViewTreeObserver;
import android.widget.TextView;

public final class MainActivity extends Activity {
  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);

    TextView contentView = new TextView(this);
    contentView.setText("Autoresearch Android Init");
    setContentView(contentView);
    contentView.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
      @Override
      public boolean onPreDraw() {
        ViewTreeObserver observer = contentView.getViewTreeObserver();
        if (observer.isAlive()) {
          observer.removeOnPreDrawListener(this);
        }
        StartupTiming.finishAtFirstPreDraw();
        reportFullyDrawn();
        return true;
      }
    });

    Log.i("Autoresearch", "AUTORESEARCH_ACTIVITY_CREATED variant=" + BuildConfig.AUTORESEARCH_VARIANT);
  }
}
