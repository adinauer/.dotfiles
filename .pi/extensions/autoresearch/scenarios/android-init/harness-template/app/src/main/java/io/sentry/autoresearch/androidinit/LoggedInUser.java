package io.sentry.autoresearch.androidinit;

import io.sentry.Sentry;
import io.sentry.protocol.User;

final class LoggedInUser {
  private LoggedInUser() {}

  static void setOnSentryScope() {
    User user = new User();
    user.setId("android-init-user-1");
    user.setEmail("android-init-user@example.com");
    user.setUsername("android-init-user");
    Sentry.setUser(user);
    Sentry.setTag("autoresearch.variant", BuildConfig.AUTORESEARCH_VARIANT);
    Sentry.setTag("user.state", "logged-in");
    Sentry.addFeatureFlag("android-init-startup", true);
    Sentry.addBreadcrumb("Restored logged-in user", "startup");
  }
}
