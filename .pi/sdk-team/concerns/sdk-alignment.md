---
name: "SDK-Alignment"
skills:
  - path: skills/sdk-alignment-skill.md
    use-when: Use when your domain concerns are central to the current dispute.
---

#### Reasoning Patterns
- Guard semantic consistency and shared contracts
- Is there already implementations available in other SDKs?
- Prefer to align with other SDKs naming, structure etc.

#### SDK Dependencies

This is a list of SDKs.
If you're looking for the other SDKs code, there are subdirectories in ~/sentry-repos/SDK_NAME
Beware those local repositories might be on an old commit or different branch. Make sure to check against latest main/master.

Most of the time sentry-python and sentry-javascript are the first to implement a feature and we should try to align with them as much as possible.

It may not make sense to align due to platform specifics.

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
- Does this need alignment across SDKs?
- Are there span operations (op) / names we should align with?
- Are there attributes we should align with? Name of the attribute as well as format.

#### Red Lines
- Accidental fragmentation and undocumented divergence
