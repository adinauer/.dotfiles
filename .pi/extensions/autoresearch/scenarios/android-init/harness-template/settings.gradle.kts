pluginManagement {
  repositories {
    google()
    mavenCentral()
    gradlePluginPortal()
  }
}

dependencyResolutionManagement {
  repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
  repositories {
    maven { url = uri(System.getenv("AUTORESEARCH_MAVEN_REPO") ?: error("AUTORESEARCH_MAVEN_REPO is required")) }
    google()
    mavenCentral()
  }
}

rootProject.name = "autoresearch-android-init-harness"
include(":app")
