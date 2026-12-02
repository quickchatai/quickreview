# What the host wrapper (scripts/qcr-host.sh), the Action (scripts/action.sh)
# and the installer (scripts/install-wrapper.sh) must agree on. POSIX sh.
# The Action and the installer source this file; the wrapper is installed on
# its own and carries a copy between its BEGIN/END markers, written and held
# equal by scripts/launcher-common-sync.mjs (tests/model-env.test.ts).

# The group that owns the login volume's files, so that a login made under one
# uid is readable under any other (the entrypoint's share_login).
LOGIN_GID=4747

# An image reference docker could not misread as an option: one token, and
# nothing a substitution could misread.
qcr_valid_image_ref() {
  case "$1" in
    '' | -* | *[!A-Za-z0-9._/:@-]*) return 1 ;;
  esac
  return 0
}
