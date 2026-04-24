export EDITOR="vim"

# shell
eval "$(/opt/homebrew/bin/brew shellenv)"

# android
export ANDROID_SDK_ROOT="/Users/adinauer/Library/Android/sdk"
export PATH="/Users/adinauer/Library/Android/sdk/tools::$PATH"
export PATH="/Users/adinauer/Library/Android/sdk/platform-tools::$PATH"
export PATH="/Users/adinauer/.pi/agent/bin::$PATH"

# python
eval "$(pyenv init --path)"

# js / node
export VOLTA_HOME="$HOME/.volta"
grep --silent "$VOLTA_HOME/bin" <<< $PATH || export PATH="$VOLTA_HOME/bin:$PATH"

# direnv
eval "$(direnv hook zsh)"
