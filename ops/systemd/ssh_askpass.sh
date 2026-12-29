#!/bin/sh
# Install immutable, root-owned mode 0755. The credential lives in systemd's
# protected service-only credentials directory, never the normal user's home.
set -eu
case "${MC_SSH_CREDENTIAL_ID:-}" in ssh-rod|ssh-quinn|ssh-nova|ssh-jarvis) ;; *) exit 1;; esac
case "${1:-}" in *"password:"|*"password: ") ;; *) exit 1;; esac
case "${CREDENTIALS_DIRECTORY:-}" in /run/credentials/*) ;; *) exit 1;; esac
file="$CREDENTIALS_DIRECTORY/$MC_SSH_CREDENTIAL_ID"
[ -f "$file" ] && [ ! -L "$file" ] || exit 1
exec /bin/cat "$file"
