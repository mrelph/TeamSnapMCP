#!/usr/bin/env bash
# Push the Worker's secrets to Cloudflare.
#
# Values come from 1Password when you point the script at an item, and from a
# hidden prompt otherwise. 1Password is optional: the Worker never talks to it,
# and running `npx wrangler secret put <NAME>` by hand does exactly the same job.
#
# Usage:
#   scripts/seed-secrets.sh                       # prompt for each value
#   scripts/seed-secrets.sh --op-item "op://Private/TeamSnap MCP"
#   OP_ITEM="op://Private/TeamSnap MCP" scripts/seed-secrets.sh
#   scripts/seed-secrets.sh --only TOKEN_ENCRYPTION_KEY
#
# With --op-item, each secret is read from the field of the same name, e.g.
#   op://Private/TeamSnap MCP/TEAMSNAP_CLIENT_SECRET
#
# Values are piped to wrangler on stdin. They are never placed on a command
# line, written to disk, or printed.
set -euo pipefail
# Never trace: with `bash -x` (or an inherited xtrace) every expanded value,
# secrets included, would be echoed to stderr.
{ set +x; } 2>/dev/null

SECRETS=(
  GITHUB_CLIENT_ID
  GITHUB_CLIENT_SECRET
  TEAMSNAP_CLIENT_ID
  TEAMSNAP_CLIENT_SECRET
  TOKEN_ENCRYPTION_KEY
)

op_item="${OP_ITEM:-}"
use_op=auto
only=""

usage() {
  sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --op-item)
      [ $# -ge 2 ] || { echo "error: --op-item needs a value" >&2; exit 2; }
      op_item="$2"; shift 2 ;;
    --no-op) use_op=no; shift ;;
    --only)
      [ $# -ge 2 ] || { echo "error: --only needs a secret name" >&2; exit 2; }
      only="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# How to invoke wrangler; override with WRANGLER="pnpm wrangler" etc.
read -r -a wrangler <<< "${WRANGLER:-npx wrangler}"

cd "$(dirname "$0")/.."

if [ "$use_op" = no ]; then
  op_item=""
elif [ -n "$op_item" ] && ! command -v op >/dev/null 2>&1; then
  echo "error: a 1Password item was given but the 'op' CLI is not installed." >&2
  echo "       Install it, or rerun with --no-op to be prompted instead." >&2
  exit 1
fi
op_item="${op_item%/}"

if [ -n "$only" ]; then
  found=no
  for name in "${SECRETS[@]}"; do [ "$name" = "$only" ] && found=yes; done
  [ "$found" = yes ] || { echo "error: unknown secret: $only (expected one of: ${SECRETS[*]})" >&2; exit 2; }
  SECRETS=("$only")
fi

if [ -n "$op_item" ]; then
  echo "Reading values from 1Password item: $op_item" >&2
else
  echo "Prompting for each value (input is hidden)." >&2
fi

# Check a value without ever echoing it.
check_value() {
  local name="$1" value="$2"
  if [ -z "$value" ]; then
    echo "error: $name is empty" >&2; return 1
  fi
  if [ "$name" = TOKEN_ENCRYPTION_KEY ]; then
    # Must decode to exactly 32 bytes (base64 or base64url).
    # Accept base64 or base64url, padded or not, as the Worker does: translate
    # the URL alphabet and restore any padding openssl needs before decoding.
    local b64 bytes
    b64=$(printf '%s' "$value" | tr '_-' '/+')
    case $(( ${#b64} % 4 )) in
      2) b64="$b64==" ;;
      3) b64="$b64=" ;;
    esac
    bytes=$(printf '%s' "$b64" | openssl base64 -d -A 2>/dev/null | wc -c | tr -d ' ') || bytes=0
    if [ "$bytes" != 32 ]; then
      echo "error: TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded." >&2
      echo "       Generate one with: openssl rand -base64 32" >&2
      return 1
    fi
  fi
}

# Collect and check every value first, so a missing field or a bad key stops
# the run before anything has been pushed.
values=()
for name in "${SECRETS[@]}"; do
  value=""
  if [ -n "$op_item" ]; then
    if ! value=$(op read --no-newline "$op_item/$name"); then
      echo "error: could not read $name from 1Password ($op_item/$name)." >&2
      echo "       Add a field named $name to the item, or rerun with --no-op." >&2
      echo "       Nothing was pushed." >&2
      exit 1
    fi
  else
    if [ ! -t 0 ]; then
      echo "error: no terminal to prompt on, and no 1Password item given." >&2; exit 1
    fi
    if [ "$name" = TOKEN_ENCRYPTION_KEY ]; then
      echo "TOKEN_ENCRYPTION_KEY: paste a key made with 'openssl rand -base64 32'." >&2
      echo "  Keep your own copy: Cloudflare will not show it again, and without it" >&2
      echo "  the stored TeamSnap tokens can't be read (you would re-link TeamSnap)." >&2
    fi
    IFS= read -r -s -p "$name: " value
    echo >&2
  fi

  if ! check_value "$name" "$value"; then
    echo "       Nothing was pushed." >&2
    exit 1
  fi
  values+=("$value")
  unset value
done

# Each secret is a separate upload, so a failure partway can leave the Worker
# with some new values and some old ones. Say exactly which, so a client id is
# never left paired with the wrong secret without anyone noticing.
for i in "${!SECRETS[@]}"; do
  if ! printf '%s' "${values[$i]}" | "${wrangler[@]}" secret put "${SECRETS[$i]}" >/dev/null; then
    unset values
    echo "error: pushing ${SECRETS[$i]} failed." >&2
    if [ "$i" -gt 0 ]; then
      echo "       Already updated: ${SECRETS[*]:0:$i}" >&2
    fi
    echo "       NOT updated:     ${SECRETS[*]:$i}" >&2
    echo "       The Worker may now hold a mix of old and new values. Fix the problem and run this again." >&2
    exit 1
  fi
  echo "  set ${SECRETS[$i]}" >&2
done
unset values

echo "Done. ${#SECRETS[@]} secret(s) pushed." >&2
