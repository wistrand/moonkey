#!/usr/bin/env bash
#
# RUNS ON: host (MTP needs USB; do not run in the container).
#
# Sideload the watchface onto a physical Garmin device over USB/MTP.
# Copies the device-specific .prg into GARMIN/Apps on the watch.
#
# Usage:
#   ./install.sh [DEVICE] [PRG]
# Examples:
#   ./install.sh                 # marq2aviator: builds + sideloads the DEV variant
#   ./install.sh fenix847mm
#   ./install.sh marq2 bin/moonkey-marq2.prg   # sideload a specific prebuilt .prg
#
# Without an explicit PRG this builds and sideloads the DEV variant
# (moonkey-dev.jungle, "Moonkey Dev"), honouring env-var settings overrides
# named after the <property id>s in resources/settings/properties.xml
# (e.g. `moonImage=1 ./install.sh fenix843mm`): each override is patched into
# properties.xml for the build, then restored. The dev sideload reads its
# settings only from the .prg, so the baked defaults ARE the effective
# settings. With an explicit PRG (arg 2) the file must already exist and is
# sideloaded as-is.
#
# `monkeyc` resolves from PATH (a container shim works: the build runs in the
# container, the .prg lands in the shared bin/, the MTP copy stays on host).
#
# Prereqs: watch plugged in via USB, unlocked, "allow file transfer" accepted.
# Needs gio (gvfs MTP backend) — already present on this system.

set -euo pipefail

DEVICE="${1:-marq2aviator}"
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PRG="${2:-}"
KEY="${CONNECTIQ_KEY:-$HOME/.connectiq/developer_key.der}"
CLI="$HOME/go/bin/connect-iq-sdk-manager-cli"

log() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. Get the .prg: explicit (must exist) or build the dev variant.
# ---------------------------------------------------------------------------
if [ -n "$PRG" ]; then
    [ -f "$PRG" ] || die "Specified .prg not found: $PRG (build it first)"
else
    PRG="$PROJECT_DIR/bin/moonkey-dev-$DEVICE.prg"
    [ -f "$KEY" ] || die "developer key not found at $KEY"
    if ! command -v monkeyc >/dev/null 2>&1; then
        export PATH="$("$CLI" sdk current-path --bin):$PATH"
    fi
    cd "$PROJECT_DIR"
    PROPS="resources/settings/properties.xml"

    # Env-var settings overrides -> patch defaults into properties.xml for
    # this build, then restore (same mechanism as the sim run scripts).
    ov=()
    while read -r id; do
        v="${!id-__UNSET__}"
        [ "$v" = "__UNSET__" ] || ov+=("$id=$v")
    done < <(grep -oE 'id="[a-zA-Z]+"' "$PROPS" | sed -E 's/id="(.*)"/\1/')
    restore() { [ -f "$PROPS.bak" ] && mv -f "$PROPS.bak" "$PROPS"; return 0; }
    if [ ${#ov[@]} -gt 0 ]; then
        log "Settings overrides: ${ov[*]}"
        cp "$PROPS" "$PROPS.bak"; trap restore EXIT
        for kv in "${ov[@]}"; do
            k="${kv%%=*}"; val="${kv#*=}"
            sed -i -E "s#(<property id=\"$k\" type=\"[a-z]+\">)[^<]*(</property>)#\1${val}\2#" "$PROPS"
        done
    fi

    log "Building DEV variant for '$DEVICE'"
    mkdir -p bin
    monkeyc -d "$DEVICE" -f moonkey-dev.jungle -o "$PRG" -y "$KEY" -w
    restore; trap - EXIT
fi
log "Sideloading $(basename "$PRG") ($(stat -c%s "$PRG") bytes) -> $DEVICE"

# ---------------------------------------------------------------------------
# 2. Locate the MTP mount, mounting the watch if needed.
# ---------------------------------------------------------------------------
GVFS_DIR="/run/user/$(id -u)/gvfs"
find_mount() { ls -d "$GVFS_DIR"/mtp* 2>/dev/null | head -1 || true; }

DEV="$(find_mount)"
if [ -z "$DEV" ]; then
    log "No MTP mount yet — trying to mount the watch"
    uri="$(gio mount -li 2>/dev/null | grep -oE 'mtp://[^ ]+' | head -1 || true)"
    [ -n "$uri" ] && gio mount "$uri" >/dev/null 2>&1 || true
    for _ in $(seq 1 15); do
        DEV="$(find_mount)"
        [ -n "$DEV" ] && break
        sleep 1
    done
fi
[ -n "$DEV" ] || die "Watch not found. Plug in via USB, unlock it, accept 'allow file transfer', then retry."
log "MTP mount: $DEV"

# ---------------------------------------------------------------------------
# 3. Find the storage root that holds GARMIN/Apps.
# ---------------------------------------------------------------------------
APPS=""
for store in "$DEV"/*; do
    for d in "GARMIN/Apps" "GARMIN/APPS" "Garmin/Apps"; do
        if [ -d "$store/$d" ]; then APPS="$store/$d"; break 2; fi
    done
done
if [ -z "$APPS" ]; then
    die "Could not locate GARMIN/Apps on the device. Storage roots seen:
$(ls -d "$DEV"/* 2>/dev/null || true)
Open one and check the path, then copy manually."
fi
log "Target folder: $APPS"

# ---------------------------------------------------------------------------
# 4. Copy the .prg (gio handles MTP better than plain cp).
# ---------------------------------------------------------------------------
DEST="$APPS/$(basename "$PRG")"
if gio copy "$PRG" "$DEST" 2>/dev/null || cp "$PRG" "$DEST"; then
    log "Copied to device."
else
    die "Copy failed. Try the file-manager method, or check free space on the watch."
fi

# ---------------------------------------------------------------------------
# 5. Flush and unmount so it's safe to unplug.
# ---------------------------------------------------------------------------
sync 2>/dev/null || true
gio mount -u "$DEV" >/dev/null 2>&1 || true

cat <<EOF

$(log "Done")
Unplug the watch. On the device, open the watch-face list
(long-press UP -> Watch Face, or Connect IQ) and select "Moonkey".
EOF
