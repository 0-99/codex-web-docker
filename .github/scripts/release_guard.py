"""Read-only release policy shared by tag creation and publication."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

STABLE = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
SHA = re.compile(r"[a-f0-9]{40}")
POLICY_FILES = (
    ".github/workflows/docker-checks.yml",
    ".github/scripts/verify_run.py",
    ".github/workflows/release.yml",
    ".github/workflows/publish.yml",
    ".github/scripts/release_guard.py",
)


def github_api(path, *, paginated=False):
    repo = os.environ["GITHUB_REPOSITORY"]
    args = ["gh", "api"]
    if paginated:
        args += ["--paginate", "--slurp"]
    value = json.loads(subprocess.check_output([*args, f"repos/{repo}/{path}"], text=True))
    return [entry for page in value for entry in page] if paginated else value


def version(tag):
    return tuple(map(int, STABLE.fullmatch(tag).groups()))


def highest(tags):
    return max((tag for tag in tags if STABLE.fullmatch(tag)), key=version, default=None)


def next_tag(previous, increment):
    major, minor, patch = version(previous or "v0.0.0")
    if increment == "major":
        return f"v{major + 1}.0.0"
    if increment == "minor":
        return f"v{major}.{minor + 1}.0"
    if increment == "patch":
        return f"v{major}.{minor}.{patch + 1}"
    raise ValueError("Expected major, minor or patch")


def history():
    # Pending and failed stable tags also reserve their version. This prevents
    # a lower release overwriting latest if a higher release pushed its image
    # but failed to publish its GitHub release.
    tags = github_api("tags?per_page=100", paginated=True)
    releases = github_api("releases?per_page=100", paginated=True)
    published = [item["tag_name"] for item in releases
                 if not item["draft"] and not item["prerelease"]]
    return highest([*(tag["name"] for tag in tags), *published]), highest(published)


def tag_object(tag):
    """Resolve the tag independently of a branch with the same name."""
    obj = github_api(f"git/ref/tags/{tag}")["object"]
    if obj["type"] == "tag":
        annotation = github_api("git/tags/" + obj["sha"])
        if annotation["tag"] != tag:
            raise ValueError("Tag annotation has a different name")
        return annotation["object"], annotation
    return obj, None



def prepare_tag(increment, selected, head):
    sha = (selected or head).lower()
    if not SHA.fullmatch(sha):
        raise ValueError("Provide a full commit SHA or leave the field blank")
    # The selected revision must be an actual commit in main at dispatch.
    if subprocess.check_output(["git", "cat-file", "-t", sha], text=True).strip() != "commit":
        raise ValueError("Expected a commit")
    subprocess.run(["git", "merge-base", "--is-ancestor", sha, head], check=True)
    # A tag push uses the workflows at that revision. Reject old revisions
    # that cannot publish through the new guarded tag-triggered pipeline.
    for path in POLICY_FILES:
        subprocess.run(["git", "cat-file", "-e", f"{sha}:{path}"], check=True)
    previous, _ = history()
    return next_tag(previous, increment), sha


def publication(channel, sha, ref):
    """Return the permitted channel tag and previous stable; None means stale."""
    if not SHA.fullmatch(sha):
        raise ValueError("Expected a full commit SHA")
    head = github_api("git/ref/heads/main")["object"]["sha"]
    if channel == "edge":
        if ref != "refs/heads/main":
            raise ValueError("Edge publication requires main")
        if head != sha:
            print("A newer main commit superseded this Edge build.")
            return None
        return "edge", ""
    if channel != "stable" or not ref.startswith("refs/tags/"):
        raise ValueError("Expected edge or a stable tag")
    tag = ref.removeprefix("refs/tags/")
    if not STABLE.fullmatch(tag):
        raise ValueError("Stable publication requires vMAJOR.MINOR.PATCH")
    target, _ = tag_object(tag)
    if target["type"] != "commit" or target["sha"] != sha:
        raise ValueError("Release tag does not point to the tested commit")
    if head != sha:
        # Only an ahead main includes the candidate commit. Diverged or
        # behind histories cannot publish as stable.
        comparison = github_api(f"compare/{sha}...{head}")
        if comparison["status"] != "ahead" or comparison["merge_base_commit"]["sha"] != sha:
            raise ValueError("Stable releases require a commit in main history")
    reserved, published = history()
    if published is not None and version(tag) <= version(published):
        raise ValueError("A published stable version cannot be overwritten")
    if reserved is not None and version(tag) < version(reserved):
        raise ValueError("A higher stable version is already reserved")
    return tag, published or ""


def output(**values):
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
        for key, value in values.items():
            print(f"{key}={value}", file=out)


if __name__ == "__main__":
    if sys.argv[1:] == ["--prepare-tag"]:
        tag, sha = prepare_tag(os.environ["INCREMENT"], os.environ["COMMIT"], os.environ["GITHUB_SHA"])
        output(tag=tag, sha=sha)
    elif len(sys.argv) == 2 and sys.argv[1] in ("edge", "stable"):
        plan = publication(sys.argv[1], os.environ["GITHUB_SHA"], os.environ["GITHUB_REF"])
        if plan:
            output(tag=plan[0], previous=plan[1])
    else:
        raise SystemExit("Expected --prepare-tag, edge or stable")
