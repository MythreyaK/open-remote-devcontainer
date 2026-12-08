ARG BASE_IMAGE
FROM ${BASE_IMAGE}

ARG HOST_UID=1000
ARG HOST_GID=1000
ARG HOST_USERNAME=user
ARG UPDATE_REMOTE_UID=true

SHELL [ "/bin/sh", "-c" ]

USER root

# TODO: stage2 shouldn't need network ideally. is it user's responsibility to install these?
# * debian/ubuntu: install only what's missing, images that have both shouldn't need network.
# * fedora by ID only: rhel-likes have "fedora" in ID_LIKE and ship curl-minimal, which conflicts
#   with `dnf install curl`. so nothing installed on rhel-likes, like 0.7.5, user's responsibility
#   for now

RUN set -e;                                                     \
_M="{{DEVCONTAINER_STAGE2";                                     \
NOUPD_MSG="UPDATE_REMOTE_UID was false";                        \
OS_ID=$(. /etc/os-release && echo "$ID");                       \
OS_LID=$(. /etc/os-release && echo "$ID_LIKE");                 \
HAS_CURL=1; command -v curl >/dev/null 2>&1 || HAS_CURL=0;      \
HAS_PGREP=1; command -v pgrep >/dev/null 2>&1 || HAS_PGREP=0;   \
case " $OS_ID $OS_LID " in                                      \
    *" alpine "*)                                               \
        apk add bash curl shadow libstdc++ procps ;;            \
    *" debian "*|*" ubuntu "*)                                  \
        if [ "$HAS_CURL$HAS_PGREP" != "11" ]; then              \
            apt-get update && apt-get install -y curl procps;   \
        fi ;;                                                   \
    " fedora "*)                                                \
        PKG_MGR="";                                             \
        for m in dnf microdnf yum; do                           \
            if command -v "$m" >/dev/null 2>&1; then            \
                PKG_MGR="$m";                                   \
                break;                                          \
            fi;                                                 \
        done;                                                   \
        if [ -n "$PKG_MGR" ]; then                              \
            "$PKG_MGR" install -y curl procps-ng;               \
        else                                                    \
            echo "${_M} WARNING: No dnf/microdnf/yum found, could not install curl procps-ng}}" 1>&2; \
        fi ;;                                                   \
esac;                                                           \
#                                               \
if [ "$UPDATE_REMOTE_UID" = "false" ]; then     \
    echo "${_M} INFO: ${NOUPD_MSG}}}";          \
    exit 0;                                     \
fi;                                             \
#                                               \
ROOT_USER_MSG="Using user root. May cause permission issues.";                                              \
FIXUP_FAIL_MSG="Not attempting to resolve user UID/GID fixup. Please fix it in a Dockerfile.";              \
USER_DNE_MSG="User '${HOST_USERNAME}' does not exist in container";                                         \
#                                                                                                           \
if [ "${HOST_USERNAME}" = "root" ]; then                                                                    \
    echo "${_M} WARNING: ${ROOT_USER_MSG}}}" 1>&2;                                                          \
    exit 0;                                                                                                 \
fi;                                                                                                         \
if getent passwd "${HOST_USERNAME}" > /dev/null; then                                                       \
    EXISTING_UID=$(id -u "${HOST_USERNAME}");                                                               \
    echo "User '${HOST_USERNAME}' exists, updating UID from ${EXISTING_UID} to ${HOST_UID}";                \
    #                                                                                                       \
    # if HOST_UID already exists, (but, obviously, with different username)                                 \
    # move that user to a new ID and update HOST_USERNAME's uid to HOST_UID                                 \
    EXISTING_USERNAME=$(getent passwd "${HOST_UID}" | cut -d: -f1 || true);                                 \
    if [ -n "${EXISTING_USERNAME}" ] && [ "${EXISTING_USERNAME}" != "${HOST_USERNAME}" ]; then              \
        NEW_UID=$((${HOST_UID}+1234));                                                                      \
        if getent passwd "${NEW_UID}" > /dev/null; then                                                     \
            echo "${_M} ERROR: ${FIXUP_FAIL_MSG}}}" 1>&2;                                                   \
            exit 1;                                                                                         \
        fi;                                                                                                 \
        echo "User '${EXISTING_USERNAME}' with ID ${HOST_UID} already exists. Moving to ${NEW_UID}";        \
        usermod -u "${NEW_UID}" "${EXISTING_USERNAME}";                                                     \
    fi;                                                                                                     \
    #                                                                                                       \
    usermod -u "${HOST_UID}" "${HOST_USERNAME}";                                                            \
    #                                                                                                       \
    # if group id exists, make that the user's primary group                                                \
    if getent group "${HOST_GID}" > /dev/null; then                                                         \
        usermod -g "${HOST_GID}" "${HOST_USERNAME}";                                                        \
    else                                                                                                    \
        # gid doesn't exist, but name does                                                                  \
        # create a new group with a new name and add user to that group                                     \
        if getent group "${HOST_USERNAME}" > /dev/null; then                                                \
            groupadd -g "${HOST_GID}" "${HOST_USERNAME}_x";                                                 \
        else                                                                                                \
            # both gid and name don't exist                                                                 \
            # add a group and make that the user's primary group                                            \
            groupadd -g "${HOST_GID}" "${HOST_USERNAME}";                                                   \
        fi;                                                                                                 \
        # update user's primary gid                                                                         \
        usermod -g "${HOST_GID}" "${HOST_USERNAME}";                                                        \
    fi;                                                                                                     \
    #                                                                                                       \
    USER_HOMEDIR=$(getent passwd "${HOST_USERNAME}" | cut -d: -f6);                                         \
    if [ -n "${USER_HOMEDIR}" ]; then                                                                       \
        mkdir -p "${USER_HOMEDIR}";                                                                         \
        chown -R "${HOST_UID}:${HOST_GID}" "${USER_HOMEDIR}";                                               \
    fi;                                                                                                     \
else                                                                                                        \
    echo "${_M} ERROR: ${USER_DNE_MSG}}}" 1>&2;                                                             \
    exit 1;                                                                                                 \
fi;                                                                                                         \
id "${HOST_USERNAME}";                                                                                      \
echo "Done";

