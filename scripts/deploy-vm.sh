#!/usr/bin/env bash
# Deploy the branch tip of this checkout to the running service, without asking any question.
#
# Run it inside the checkout, on the machine that serves the panel:
#     cd ~/dsh-superagent && ./scripts/deploy-vm.sh
# From a workstation, one line:
#     ssh <vm> 'cd ~/dsh-superagent && ./scripts/deploy-vm.sh'
#
# What it does: fetch the branch from the deploy remote, refuse anything that is not a
# fast-forward, install dependencies only when the lockfile changed, build, restart, and
# translate the service status into the same exit codes `scripts/dsh-superagent` uses.
#
# Options:
#   --branch <name>  branch to deploy (default: the checked-out branch)
#   --remote <name>  git remote to fetch from (default: $DEPLOY_REMOTE or `gitee`)
#   --dry-run        fetch and report what would happen; change nothing
#   --force          rebuild and restart even when already at the branch tip
#   --no-install     never run pnpm install
#   --no-build       skip the build
#   --no-restart     update and build, leave the service alone
#   --help
#
# Exit codes: 0 deployed (or already current); 1 the update or the service failed;
#             2 the service runs but a component reports an error; 3 the service waits
#             for setup. Neither 2 nor 3 is fixed by another restart: a person decides.
set -euo pipefail

REMOTE=${DEPLOY_REMOTE:-gitee}
BRANCH=""
DRY=0
FORCE=0
DO_INSTALL=1
DO_BUILD=1
DO_RESTART=1

say() { printf '%s\n' "$*"; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BRANCH=${2:?--branch needs a name}; shift 2 ;;
    --remote) REMOTE=${2:?--remote needs a name}; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --force) FORCE=1; shift ;;
    --no-install) DO_INSTALL=0; shift ;;
    --no-build) DO_BUILD=0; shift ;;
    --no-restart) DO_RESTART=0; shift ;;
    --help|-h) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

# The script changes the checkout it is called in, never some other directory.
ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die 'not inside a git checkout'
cd "$ROOT"
[ -f scripts/dsh-superagent ] || die "$ROOT does not look like dsh-superagent (scripts/dsh-superagent is missing)"

BRANCH=${BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
[ "$BRANCH" != HEAD ] || die 'detached HEAD: name the branch with --branch'

BEFORE=$(git rev-parse HEAD)
TARGET="refs/remotes/$REMOTE/$BRANCH"

say "deploy: $ROOT"
say "  branch   $BRANCH (from $REMOTE)"
say "  current  $(git rev-parse --short "$BEFORE")"

git fetch --quiet --prune "$REMOTE" "+refs/heads/$BRANCH:$TARGET" \
  || die "cannot fetch $BRANCH from $REMOTE (check the remote and the deploy key)"
TIP=$(git rev-parse "$TARGET")
say "  target   $(git rev-parse --short "$TIP")"

# An operator's uncommitted work on the server must never be merged over or dropped.
if [ -n "$(git status --porcelain)" ]; then
  die "the checkout has uncommitted changes; commit or stash them first:
$(git status --short | sed 's/^/  /')"
fi

if [ "$TIP" = "$BEFORE" ]; then
  if [ "$FORCE" -eq 0 ]; then
    say 'already at the branch tip; nothing to do (use --force to rebuild and restart anyway)'
    exit 0
  fi
  say 'already at the branch tip; rebuilding and restarting because of --force'
fi

# A deploy is a fast-forward or nothing: a merge, a rewrite or a diverged server would
# need a person to look at it.
if [ "$TIP" != "$BEFORE" ] && ! git merge-base --is-ancestor "$BEFORE" "$TIP"; then
  die "$BRANCH and this checkout diverged (or the server has commits of its own); not a fast-forward.
  server $(git rev-parse --short "$BEFORE")  target $(git rev-parse --short "$TIP")
  Merge or reset by hand, then run this again."
fi

CHANGED=""
if [ "$TIP" != "$BEFORE" ]; then
  CHANGED=$(git diff --name-only "$BEFORE" "$TIP")
fi

if [ "$DRY" -eq 1 ]; then
  say 'dry run: nothing was changed'
  if [ "$TIP" = "$BEFORE" ]; then
    say '  would rebuild and restart (--force)'
  else
    say "  would fast-forward $(git rev-parse --short "$BEFORE") -> $(git rev-parse --short "$TIP")"
    say "  changed files: $(printf '%s\n' "$CHANGED" | wc -l)"
    printf '%s\n' "$CHANGED" | sed 's/^/    /'
    if printf '%s\n' "$CHANGED" | grep -qx -e 'package.json' -e 'pnpm-lock.yaml'; then
      say '  would run pnpm install (the lockfile changed)'
    fi
    [ "$DO_BUILD" -eq 1 ] && say '  would run pnpm build'
    [ "$DO_RESTART" -eq 1 ] && say '  would restart the service'
  fi
  exit 0
fi

if [ "$TIP" != "$BEFORE" ]; then
  git merge --ff-only --quiet "$TIP" || die 'fast-forward failed'
  say "  updated  $(git rev-parse --short "$BEFORE") -> $(git rev-parse --short "$(git rev-parse HEAD)")"
fi

if [ "$DO_INSTALL" -eq 1 ] && { [ -z "$CHANGED" ] || printf '%s\n' "$CHANGED" | grep -qx -e 'package.json' -e 'pnpm-lock.yaml'; }; then
  command -v pnpm >/dev/null 2>&1 || die 'pnpm is not on PATH'
  say '  install  pnpm install --frozen-lockfile'
  pnpm install --frozen-lockfile --reporter=silent || die 'pnpm install failed'
fi

if [ "$DO_BUILD" -eq 1 ]; then
  command -v pnpm >/dev/null 2>&1 || die 'pnpm is not on PATH'
  say '  build    pnpm build'
  pnpm build >/tmp/deploy-build.log 2>&1 || {
    tail -n 25 /tmp/deploy-build.log >&2
    die 'pnpm build failed (full log: /tmp/deploy-build.log)'
  }
  say "  build    ok ($(grep -c . /tmp/deploy-build.log) lines of output)"
fi

if [ "$DO_RESTART" -eq 0 ]; then
  say 'deployed; the service was not restarted (--no-restart)'
  exit 0
fi

say '  restart  scripts/dsh-superagent restart'
set +e
./scripts/dsh-superagent restart
STATUS=$?
set -e
case "$STATUS" in
  0) say 'deployed and running' ;;
  1) say 'deploy: the service is not running after the restart; see .artifacts/dsh-superagent-*.log' >&2; exit 1 ;;
  2) say 'deploy: updated, but a component reports an error; a restart does not fix it (see the output above)' >&2; exit 2 ;;
  3) say 'deploy: updated, but the service waits for setup; open the panel and finish it' >&2; exit 3 ;;
  *) say "deploy: the restart exited $STATUS" >&2; exit 1 ;;
esac
