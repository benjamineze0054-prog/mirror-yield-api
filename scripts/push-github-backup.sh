#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${GITHUB_PAT:-}" ]]; then
  echo "GITHUB_PAT is not set. Add it as a project secret before pushing." >&2
  exit 1
fi

if ! git remote get-url github-backup >/dev/null 2>&1; then
  echo "The github-backup remote is not configured." >&2
  exit 1
fi

askpass_dir="$(mktemp -d)"
trap 'rm -rf "$askpass_dir"' EXIT

cat > "$askpass_dir/askpass" <<'ASKPASS'
#!/bin/sh
case "$1" in
  *Username*) printf '%s\n' 'x-access-token' ;;
  *) printf '%s\n' "$GITHUB_PAT" ;;
esac
ASKPASS
chmod 700 "$askpass_dir/askpass"

# Replit's system Git config routes github.com through an OAuth proxy. This
# project uses its own project secret for this explicit backup push instead.
export GIT_CONFIG_NOSYSTEM=1
export GIT_ASKPASS="$askpass_dir/askpass"
export GIT_ASKPASS_REQUIRE=force
export GIT_TERMINAL_PROMPT=0

git push github-backup HEAD:main
