#!/bin/sh
# Builds the kaspad command line from /conf/kaspad.args (one argument per line,
# written by the manager UI) and always forces the flags the stack depends on.
set -eu

ARGS_FILE="${KASPAD_ARGS_FILE:-/conf/kaspad.args}"
APPDIR="${KASPAD_APPDIR:-/data}"

set --

if [ -f "$ARGS_FILE" ]; then
    # `read` drops the final line when the file has no trailing newline, so feed
    # it one. IFS is cleared to preserve leading/trailing spaces inside a value.
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            '' | '#'*) continue ;;
        esac
        set -- "$@" "$line"
    done <"$ARGS_FILE"
fi

# An args file was named (the image always names one) but is missing or holds no
# arguments: emptied by a full disk, say. kaspad with no arguments is a mainnet
# node, and in the testnet container it would sync mainnet into the testnet
# volume. Stopping here is the safe failure; the panel writes the file again on
# any node settings save.
if [ -n "${KASPAD_ARGS_FILE:-}" ] && [ "$#" -eq 0 ]; then
    if [ -f "$ARGS_FILE" ]; then
        echo "kaspad not started: $ARGS_FILE has no arguments in it. Save the node settings in the panel to write it again." >&2
    else
        echo "kaspad not started: $ARGS_FILE is missing. Save the node settings in the panel to write it again." >&2
    fi
    exit 1
fi

# --appdir is enforced here rather than in the args file so the UI cannot turn
# it off, and --yes keeps kaspad from blocking on a prompt.
#
# --utxoindex is a setting now, and it is read from the args file's
# `# utxoindex-managed:` marker rather than from an argument. kaspad has no flag
# for the off state and refuses a repeated --utxoindex, so the flag itself can
# only ever be added here, exactly once.
#
# No marker means the file was written before the setting existed, by an install
# that has been indexing all along, so the index stays on for it.
UTXOINDEX=--utxoindex
if [ -f "$ARGS_FILE" ] && grep -q '^# utxoindex-managed: off' "$ARGS_FILE"; then
    UTXOINDEX=""
fi

# UTXOINDEX is deliberately unquoted: empty has to disappear, not become "".
echo "kaspad --appdir=${APPDIR} --yes ${UTXOINDEX} $*"
# shellcheck disable=SC2086
exec kaspad --appdir="$APPDIR" --yes ${UTXOINDEX} "$@"
