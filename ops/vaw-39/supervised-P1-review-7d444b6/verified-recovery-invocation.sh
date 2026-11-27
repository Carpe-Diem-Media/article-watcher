#!/bin/sh
# Execute from a trusted, independently reviewed copy of this wrapper.
set -eu
[ "$#" -eq 11 ] || { echo RECOVERY_USAGE >&2; exit 64; }
node24=$1
launcher_sha=$2
env_file=$3
launcher=$4
shift 4
case "$node24:$launcher" in /*:/*) ;; *) exit 64 ;; esac
case "$launcher_sha" in *[!0-9a-f]*|'') exit 64 ;; esac
[ "${#launcher_sha}" -eq 64 ] || exit 64
[ -f "$launcher" ] && [ ! -L "$launcher" ] || exit 65
[ "$(stat -c '%u:%a:%h' -- "$launcher")" = "$(id -u):600:1" ] || exit 65
[ "$(stat -c '%u:%a' -- "$(dirname -- "$launcher")")" = "$(id -u):700" ] || exit 65
[ "$(realpath -- "$launcher")" = "$launcher" ] || exit 65
sum=$(sha256sum -- "$launcher")
[ "${sum%% *}" = "$launcher_sha" ] || { echo RECOVERY_LAUNCHER_DIGEST >&2; exit 65; }
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED LD_PRELOAD DYLD_INSERT_LIBRARIES
exec "$node24" "$launcher" "$@" "$env_file"
