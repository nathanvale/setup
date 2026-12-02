#!/bin/bash

# @raycast.schemaVersion 1
# @raycast.title Trim Leading Whitespace on Clipboard
# @raycast.mode silent
# @raycast.packageName Clipboard

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
pbpaste | sed 's/^[[:space:]]*//' | pbcopy
