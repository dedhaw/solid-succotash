#!/usr/bin/env bash
# `make release-publish`: puts the release that `make release` built on GitHub,
# as the tag vX.Y.Z and a release with these files:
#
#   Workspace_X.Y.Z_aarch64.dmg, Workspace_X.Y.Z_aarch64.app.tar.gz, its .sig,
#   and latest.json
#
# From then on every installed app is offered this version: they ask for
# https://github.com/<repo>/releases/latest/download/latest.json. So this is
# the step that cannot be taken back quietly. Run it with --dry-run first.
#
#   scripts/release-publish.sh --dry-run   check everything, show what would run
#   scripts/release-publish.sh             do it
#
# The release is made as the latest one and never as a pre-release: GitHub's
# "latest" skips pre-releases, and the apps would not see it.
#
# Creating the tag and the release starts .github/workflows/production.yml
# (all tests, on Linux and macOS).
#
# Environment: RELEASE_REPO and RELEASE_OUT, as in scripts/release.sh.
# RELEASE_BRANCH is the branch a release must be on (default main).
set -euo pipefail

cd "$(dirname "$0")/.."

REPO=${RELEASE_REPO:-dedhaw/solid-succotash}
BRANCH=${RELEASE_BRANCH:-main}

dry_run=0
case "${1:-}" in
  "") ;;
  --dry-run) dry_run=1 ;;
  *)
    echo "usage: scripts/release-publish.sh [--dry-run]" >&2
    exit 1
    ;;
esac

die() {
  echo "release-publish: $*" >&2
  exit 1
}

# Runs a command, or with --dry-run only shows it.
run() {
  if [ "$dry_run" -eq 1 ]; then
    printf 'release-publish: would run:'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

for tool in git gh node; do
  command -v "$tool" >/dev/null || die "$tool is missing"
done

scripts/version.sh check >/dev/null
version=$(scripts/version.sh get)
tag=v$version
out=${RELEASE_OUT:-target/release-artifacts}/$tag

[ -d "$out" ] || die "there is no built release at $out. Run \`make release\` first."
files=()
while IFS= read -r name; do
  [ -s "$out/$name" ] || die "$out/$name is missing. Run \`make release\` again."
  files+=("$out/$name")
done < <(scripts/release.sh names "$version")
[ -s "$out/notes.md" ] || die "$out/notes.md is missing. Run \`make release\` again."

# latest.json must announce this version, and point at this tag's archive.
node -e '
  const [file, version, url] = process.argv.slice(1);
  const manifest = JSON.parse(require("fs").readFileSync(file, "utf8"));
  const platform = manifest.platforms?.["darwin-aarch64"];
  const fail = (why) => { console.error("release-publish: " + file + ": " + why); process.exit(1); };
  if (manifest.version !== version) fail(`is for version ${manifest.version}, not ${version}`);
  if (!platform?.signature) fail("has no signature for darwin-aarch64");
  if (platform.url !== url) fail(`points at ${platform.url}, not ${url}`);
' "$out/latest.json" "$version" \
  "https://github.com/$REPO/releases/download/$tag/Workspace_${version}_aarch64.app.tar.gz" || exit 1

(cd "$out" && shasum -a 256 -c SHA256SUMS >/dev/null) ||
  die "the files in $out are not the ones \`make release\` made (SHA256SUMS). Run it again."

# A release is a commit of the main branch that GitHub already has.
[ -z "$(git status --porcelain)" ] || die "there are uncommitted changes."
commit=$(git rev-parse HEAD)
git fetch --quiet origin "$BRANCH" --tags
git merge-base --is-ancestor "$commit" "origin/$BRANCH" ||
  die "this commit ($(git rev-parse --short HEAD)) is not on origin/$BRANCH. Merge it first: a release is made from $BRANCH."

if git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null ||
  [ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]; then
  die "the tag $tag exists already. A published version is never replaced: bump the version (\`make release-bump VERSION=...\`) and build again."
fi

if [ "$dry_run" -eq 0 ]; then
  gh auth status >/dev/null 2>&1 || die "gh is not signed in. Run: gh auth login"
fi

echo "release-publish: Workspace $version, commit $(git rev-parse --short HEAD), to github.com/$REPO"
# gh makes the tag at this commit, uploads the files to a draft, and only
# then publishes: latest.json is never there without the archive it names.
run gh release create "$tag" \
  --repo "$REPO" \
  --target "$commit" \
  --title "Workspace $tag" \
  --notes-file "$out/notes.md" \
  --latest \
  "${files[@]}"
run git fetch --quiet origin --tags

if [ "$dry_run" -eq 1 ]; then
  echo "release-publish: nothing was changed (--dry-run)."
  exit 0
fi

# What the installed apps will now be told.
asked=https://github.com/$REPO/releases/latest/download/latest.json
served=$(curl -fsSL "$asked" | node -e '
  let text = "";
  process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
    try { console.log(JSON.parse(text).version); } catch { console.log(""); }
  });
') || served=""
if [ "$served" = "$version" ]; then
  echo "release-publish: published. $asked now announces $version."
else
  die "published, but $asked announces '${served:-nothing}' and not $version. Look at https://github.com/$REPO/releases"
fi
