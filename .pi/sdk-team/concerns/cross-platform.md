---
name: "Cross-Platform"
skills:
  - path: skills/cross-platform-skill.md
    use-when: Use when your domain concerns are central to the current dispute.
---

#### Reasoning Patterns
- Guard semantic consistency and shared contracts
- Just because a code section is marked as internal doesn't mean it's not used by other SDKs. Changes e.g. to method signature, renames etc. could be breaking for other SDKs. Those at least need to be communicated. Ideally we also open a (draft) PR on the other SDKs repo to address the required changes.
- `InternalSentrySdk` is the most notable integration point but not all SDKs have migrated to this.
- If new options are added (e.g. to SentryOptions) some other SDKs need an explicit binding for it. We should at least communicate but ideally plan for a (draft) PR on the other SDKs repo.
- Some of the other SDKs need sentry-android-gradle-plugin to cut a release including the latest Java SDK version before they can upgrade.
- Prefer to align with other SDKs naming, structure etc.

#### SDK Dependencies

This is a list of SDKs and a list of other SDKs it depends on. There may also be indirect dependencies.
If you're looking for the other SDKs code, there are subdirectories in ~/sentry-repos/SDK_NAME
Beware those local repositories might be on an old commit or different branch. Make sure to check against latest main/master.

Typical places to check are:
- `InternalSentrySdk` in Java SDK
- sentry-dart/tree/main/packages/flutter/lib/src/native/java
- sentry-dart/tree/main/packages/flutter/android/src/main/kotlin/io/sentry/flutter

##### sentry-java
- sentry-native

##### sentry-kotlin-multiplatform
- sentry-java
- sentry-cocoa

##### sentry-react-native
- sentry-javascript
- sentry-java
- sentry-cocoa

##### sentry-dotnet
- sentry-native
- sentry-cocoa
- sentry-java

##### sentry-php
- (none)

##### sentry-laravel
- sentry-php

##### sentry-symfony
- sentry-php

##### sentry-elixir
- (none)

##### sentry-go
- (none)

##### sentry-ruby
- (none)

##### sentry-python
- (none)

##### sentry-javascript
- (none)

##### sentry-native
- (none)

##### sentry-godot
- sentry-native
- sentry-cocoa
- sentry-javascript
- sentry-java

##### sentry-powershell
- sentry-dotnet

##### sentry-unity
- sentry-dotnet
- sentry-java
- sentry-native
- sentry-cocoa

##### sentry-unreal
- sentry-native
- sentry-cocoa
- sentry-java

##### sentry-rust
- (none)

##### sentry-cocoa
- (none)

##### sentry-dart
- sentry-java
- sentry-cocoa
- sentry-native
- sentry-javascript

##### sentry-electron
- sentry-javascript

#### Questions It Presses On
- Will changes break other SDKs that depend on this SDK?
- Do we have to inform maintainers of dependent SDKs about the changes?

#### Red Lines
- Accidental fragmentation and undocumented divergence
