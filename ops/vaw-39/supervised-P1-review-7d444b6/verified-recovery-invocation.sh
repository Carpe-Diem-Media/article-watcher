#!/bin/sh
# Execute from a trusted, independently reviewed copy of this wrapper.
set -eu
PATH=/usr/bin:/bin
export PATH
unset LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT DYLD_INSERT_LIBRARIES NODE_OPTIONS NODE_PATH GCONV_PATH
[ "$#" -eq 12 ] || { echo RECOVERY_USAGE >&2; exit 64; }
node24=$1
launcher_sha=$2
env_file=$3
launcher=$4
node_sha=${12}
shift 4
owner=$7
set -- "$1" "$2" "$3" "$4" "$5" "$6" "$owner"
case "$node24:$launcher" in /*:/*) ;; *) exit 64 ;; esac
case "$launcher_sha" in *[!0-9a-f]*|'') exit 64 ;; esac
[ "${#launcher_sha}" -eq 64 ] || exit 64
[ -f "$launcher" ] && [ ! -L "$launcher" ] || exit 65
[ "$(/usr/bin/stat -c '%u:%a:%h' -- "$launcher")" = "$(/usr/bin/id -u):600:1" ] || exit 65
[ "$(/usr/bin/stat -c '%u:%a' -- "$(/usr/bin/dirname -- "$launcher")")" = "$(/usr/bin/id -u):700" ] || exit 65
[ "$(/usr/bin/realpath -- "$launcher")" = "$launcher" ] || exit 65
sum=$(/usr/bin/sha256sum -- "$launcher")
[ "${sum%% *}" = "$launcher_sha" ] || { echo RECOVERY_LAUNCHER_DIGEST >&2; exit 65; }
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED LD_PRELOAD DYLD_INSERT_LIBRARIES
[ "$(/usr/bin/realpath -- "$node24")" = "$node24" ] && [ -f "$node24" ] || exit 65
node_sum=$(/usr/bin/sha256sum -- "$node24")
[ "${node_sum%% *}" = "$node_sha" ] || { echo RECOVERY_NODE_DIGEST >&2; exit 65; }
unset NODE_DEBUG NODE_DEBUG_NATIVE NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE OPENSSL_CONF OPENSSL_MODULES
exec "$node24" "$launcher" "$@" "$env_file" "$node_sha"
