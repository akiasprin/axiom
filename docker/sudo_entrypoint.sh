#!/bin/sh
set -eu

uid=$1
gid=$2
shift 2
case "$uid" in ''|*[!0-9]*) exit 2 ;; esac
case "$gid" in ''|*[!0-9]*) exit 2 ;; esac
[ "$uid" -gt 0 ]

if ! /usr/bin/getent group "$gid" >/dev/null; then
    /usr/sbin/groupadd --gid "$gid" "axiom-gid-$gid"
fi
if ! /usr/bin/getent passwd "$uid" >/dev/null; then
    (
        set --
        if /usr/bin/awk -v uid="$uid" '
            BEGIN { min = 1000; max = 60000 }
            $1 == "UID_MIN" { min = $2 }
            $1 == "UID_MAX" { max = $2 }
            END { exit !(uid < min || uid > max) }
        ' /etc/login.defs; then
            # Preserve useradd's default of skipping subordinate IDs for out-of-range UIDs.
            set -- --key "UID_MIN=$uid" --key "UID_MAX=$uid" \
                --key SUB_UID_COUNT=0 --key SUB_GID_COUNT=0
        fi
        /usr/sbin/useradd --uid "$uid" --gid "$gid" --home-dir /tmp \
            --no-create-home --no-user-group --no-log-init --shell /bin/bash "$@" "axiom-uid-$uid"
    )
fi

# Numeric matching also covers UIDs already assigned to an image account.
sudoers=/etc/sudoers.d/axiom
umask 077
printf '#%s ALL=(root) NOPASSWD: ALL\n' "$uid" > "$sudoers"
/bin/chmod 0440 "$sudoers"
/usr/sbin/visudo -c -q
umask 022

if ! /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups -- /usr/bin/sudo -n /usr/bin/true; then
    printf '%s\n' 'Axiom could not enable container sudo under this Docker runtime.' >&2
    exit 1
fi
export AXIOM_DOCKER_SUDO=1
exec /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups -- "$@"
