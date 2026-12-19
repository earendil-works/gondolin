#!/usr/bin/env bash
# Sets up npm trusted publishing (OIDC from GitHub Actions) for every package
# the Release workflow publishes, so `npm publish --provenance` in
# .github/workflows/release.yml works without an npm token.
#
#   scripts/npm-trusted-publishing.sh [--dry-run]
#
# For each package (host/ and packages/*):
# 1. If the name does not exist on npm yet, publish a placeholder `0.0.0`
#    (npm only accepts a trusted publisher for an existing package) and
#    deprecate it. The placeholder keeps the real package's `os`/`cpu`, has no
#    files and points to @earendil-works/gondolin; the first real release
#    becomes `latest`. npm also adds its own `0.0.0-stage` version to a new
#    package and makes ours visible asynchronously (up to ~2 minutes); the
#    deprecation retries, and a rerun catches up on anything that failed.
# 2. If the package has no trusted publisher, add GitHub Actions
#    earendil-works/gondolin, workflow release.yml, with publish permission.
#    An existing configuration that matches is left alone; one that does not
#    is reported and not changed (npm allows one per package: fix it with
#    `npm trust revoke` and run this again).
#
# Needs npm >= 11.15, `npm login` as a maintainer of @earendil-works with 2FA
# enabled. npm's 2FA is a browser confirmation: the script opens it (npm only
# does that on a terminal) and waits; ticking "skip two-factor authentication
# for the next 5 minutes" covers the publishes and trust calls, while each
# deprecation still asks. With
# --dry-run nothing is changed; without a login it can only check existence.
# shellcheck disable=SC2012,SC2016,SC2001 # plain package dir names; literal backticks; indent
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

REPO=earendil-works/gondolin
WORKFLOW=release.yml
PLACEHOLDER_VERSION=0.0.0
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

ERRORS=0

# Runs an npm command that may need 2FA. npm only does its browser 2FA flow
# on a terminal, so do it here: on EOTP open the auth URL, poll the done URL
# for the one-time token and run the command again with --otp. Output goes
# to stdout; the command must be run with --json so npm prints the URLs
# unredacted.
npm_2fa() {
  local out auth done_url token npmrc_token
  if out=$("$@" 2>&1); then
    printf '%s\n' "$out"
    return 0
  fi
  auth=$(printf '%s' "$out" | grep -oE 'https://www\.npmjs\.com/auth/cli/[A-Za-z0-9-]+' | head -1 || true)
  done_url=$(printf '%s' "$out" | grep -oE 'https://registry\.npmjs\.org/-/v1/done\?authId=[A-Za-z0-9-]+' | head -1 || true)
  if [ -z "$auth" ] || [ -z "$done_url" ]; then
    printf '%s\n' "$out"
    return 1
  fi
  printf '  2FA   confirm in the browser (tick "skip for 5 minutes"): %s\n' "$auth" >&2
  if command -v open >/dev/null; then open "$auth"; elif command -v xdg-open >/dev/null; then xdg-open "$auth" >/dev/null 2>&1 || true; fi
  npmrc_token=$(sed -n 's#^//registry\.npmjs\.org/:_authToken=##p' "$(npm config get userconfig)" | head -1)
  token=""
  for _ in $(seq 1 150); do
    token=$(curl -fsS ${npmrc_token:+-H "Authorization: Bearer $npmrc_token"} "$done_url" 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).token||"")}catch{}})' || true)
    [ -n "$token" ] && break
    sleep 2
  done
  if [ -z "$token" ]; then
    echo "2FA not confirmed within 5 minutes"
    return 1
  fi
  "$@" --otp="$token" 2>&1
}

ok() { printf '  ok    %s\n' "$*"; }
todo() { printf '  TODO  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; ERRORS=$((ERRORS + 1)); }

npm_version=$(npm --version)
if ! node -e 'const [a,b]=process.argv[1].split(".").map(Number); process.exit(a>11||(a===11&&b>=15)?0:1)' "$npm_version"; then
  echo "npm $npm_version is too old: npm trust needs >= 11.15 (npm install -g npm@^11.15.0)" >&2
  exit 1
fi

if user=$(npm whoami 2>/dev/null); then
  echo "npm user: $user"
  LOGGED_IN=1
else
  LOGGED_IN=0
  if [ "$DRY_RUN" = 0 ]; then
    echo "not logged in to npm: run 'npm login' (an @earendil-works maintainer with 2FA) first" >&2
    exit 1
  fi
  echo "not logged in to npm: only checking which packages exist"
fi

PKG_DIRS="host $(ls -d packages/*/ | sed 's#/$##')"

for dir in $PKG_DIRS; do
  name=$(node -p "require('./$dir/package.json').name")
  echo
  echo "==> $name"

  # 1. the package must exist before a trusted publisher can be added
  published=0
  if npm view "$name" name >/dev/null 2>&1; then
    ok "exists on npm (latest $(npm view "$name" version 2>/dev/null))"
  elif [ "$DRY_RUN" = 1 ]; then
    todo "missing on npm: would publish placeholder $PLACEHOLDER_VERSION and deprecate it"
  else
    tmp=$(mktemp -d)
    node - "$dir/package.json" "$tmp/package.json" "$PLACEHOLDER_VERSION" <<'EOF'
const fs = require("node:fs");
const [src, dst, version] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(src, "utf8"));
const placeholder = {
  name: pkg.name,
  version,
  description: `Placeholder reserving ${pkg.name} for trusted publishing; install @earendil-works/gondolin instead`,
  license: pkg.license,
  repository: pkg.repository,
  ...(pkg.os && { os: pkg.os }),
  ...(pkg.cpu && { cpu: pkg.cpu }),
  files: ["README.md"],
};
fs.writeFileSync(dst, `${JSON.stringify(placeholder, null, 2)}\n`);
EOF
    printf '# %s\n\nPlaceholder that reserves the name for trusted publishing from\nhttps://github.com/%s. Install `@earendil-works/gondolin`, which pulls in the\nright platform package.\n' \
      "$name" "$REPO" > "$tmp/README.md"
    if out=$(cd "$tmp" && npm_2fa npm publish --json --access public --provenance=false --tag latest); then
      ok "published placeholder $PLACEHOLDER_VERSION"
      published=1
    else
      fail "publishing the placeholder failed: $out"
      rm -rf "$tmp"
      continue
    fi
    rm -rf "$tmp"
  fi

  # 1b. a placeholder of ours stays deprecated
  if [ "$published" = 1 ] || [ "$(npm view "$name@$PLACEHOLDER_VERSION" description 2>/dev/null)" = \
    "Placeholder reserving $name for trusted publishing; install @earendil-works/gondolin instead" ]; then
    if [ "$published" = 0 ] && [ -n "$(npm view "$name@$PLACEHOLDER_VERSION" deprecated 2>/dev/null)" ]; then
      ok "placeholder $PLACEHOLDER_VERSION deprecated"
    elif [ "$DRY_RUN" = 1 ] || [ "$LOGGED_IN" = 0 ]; then
      todo "would deprecate placeholder $PLACEHOLDER_VERSION"
    else
      # a just-published package can 404 for a few seconds
      deprecated=0
      for _ in 1 2 3 4 5 6; do
        if out=$(npm_2fa npm deprecate --json "$name@$PLACEHOLDER_VERSION" \
          "Placeholder; install @earendil-works/gondolin, which pulls in the right platform package"); then
          deprecated=1
          break
        fi
        sleep 10
      done
      if [ "$deprecated" = 1 ]; then
        ok "deprecated placeholder $PLACEHOLDER_VERSION"
      else
        fail "could not deprecate $name@$PLACEHOLDER_VERSION: $out"
      fi
    fi
  fi

  # 2. the trusted publisher
  if [ "$LOGGED_IN" = 0 ]; then
    todo "trusted publisher not checked (not logged in)"
    continue
  fi
  if [ "$DRY_RUN" = 1 ] && ! npm view "$name" name >/dev/null 2>&1; then
    todo "trusted publisher: would add GitHub Actions $REPO $WORKFLOW once the package exists"
    continue
  fi
  if ! list=$(npm_2fa npm trust list "$name" --json); then
    fail "npm trust list failed: $list"
    continue
  fi
  if [ -z "$(echo "$list" | tr -d '[:space:]')" ] || echo "$list" | grep -q "No trust configurations"; then
    if [ "$DRY_RUN" = 1 ]; then
      todo "no trusted publisher: would add GitHub Actions $REPO $WORKFLOW (publish)"
    elif out=$(npm_2fa npm trust github "$name" --repository "$REPO" --file "$WORKFLOW" --allow-publish --yes --json); then
      ok "added trusted publisher GitHub Actions $REPO $WORKFLOW"
      sleep 2
    else
      fail "npm trust github failed: $out"
    fi
  elif echo "$list" | grep -q "\"repository\": \"$REPO\"" &&
    echo "$list" | grep -q "\"file\": \"$WORKFLOW\"" &&
    ! echo "$list" | grep -q '"environment"'; then
    ok "trusted publisher GitHub Actions $REPO $WORKFLOW"
  else
    fail "trusted publisher does not match $REPO $WORKFLOW (npm allows one; npm trust revoke it and rerun):"
    echo "$list" | sed 's/^/        /'
  fi
done

echo
if [ "$ERRORS" -gt 0 ]; then
  echo "$ERRORS error(s)"
  exit 1
fi
echo "done"
