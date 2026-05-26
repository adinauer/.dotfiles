plugins { id("com.android.application") }

val autoresearchBtrace = providers.gradleProperty("autoresearchBtrace").map(String::toBoolean).orElse(false).get()

android {
  namespace = "io.sentry.autoresearch.androidinit"
  compileSdk = 36

  defaultConfig {
    applicationId = "io.sentry.autoresearch.androidinit"
    minSdk = 23
    targetSdk = 36
    versionCode = 1
    versionName = "1.0"
    manifestPlaceholders["sentryDsn"] = System.getenv("AUTORESEARCH_DSN") ?: ""
  }

  flavorDimensions += "initMode"
  productFlavors {
    create("manual") {
      dimension = "initMode"
      applicationIdSuffix = ".manual"
      buildConfigField("String", "AUTORESEARCH_VARIANT", "\"manual-cold-start\"")
      buildConfigField("String", "AUTORESEARCH_DSN", "\"${System.getenv("AUTORESEARCH_DSN") ?: ""}\"")
      buildConfigField("boolean", "AUTORESEARCH_ENABLE_BTRACE", autoresearchBtrace.toString())
    }
    create("autoProvider") {
      dimension = "initMode"
      applicationIdSuffix = ".autoprovider"
      buildConfigField("String", "AUTORESEARCH_VARIANT", "\"auto-provider-cold-start\"")
      buildConfigField("String", "AUTORESEARCH_DSN", "\"${System.getenv("AUTORESEARCH_DSN") ?: ""}\"")
      buildConfigField("boolean", "AUTORESEARCH_ENABLE_BTRACE", autoresearchBtrace.toString())
    }
  }

  buildFeatures { buildConfig = true }
}

dependencies {
  implementation("io.sentry:sentry-android:${System.getenv("AUTORESEARCH_SENTRY_VERSION") ?: "8.41.0"}")
  if (autoresearchBtrace) {
    implementation("com.bytedance.btrace:rhea-inhouse:3.0.0")
  }
}
