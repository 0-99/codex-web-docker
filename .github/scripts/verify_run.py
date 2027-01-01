"""Verify the independently recorded manual tag-creation gate."""

import os
import re
import subprocess
import sys
from pathlib import Path

# Isolated mode normally omits the script directory; use only this trusted
# checkout for the sibling policy module.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_guard import STABLE, github_api, output, tag_object


def verified(tag, sha, repo, owner):
    if not STABLE.fullmatch(tag):
        return False
    target, annotation = tag_object(tag)
    if (target["type"] != "commit" or target["sha"] != sha
            or not annotation or annotation.get("verification", {}).get("verified") is not True):
        return False
    # GitHub may include the armored signature in an SSH tag message.
    message = annotation["message"].partition("\n-----BEGIN SSH SIGNATURE-----")[0]
    match = re.fullmatch(rf"Release {re.escape(tag)}\n\nTriggered-by: @([\w-]+)\n"
                         r"Validation-run: ([0-9]+)", message.strip())
    if not match:
        return False

    caller, run_id = match.groups()
    path = "actions/runs/" + run_id
    run = github_api(path)
    if not (run["path"] == ".github/workflows/stable.yml"
            and run["event"] == "workflow_dispatch" and run["run_attempt"] == 1
            and run["head_branch"] == "main" and run["head_repository"]["full_name"] == repo
            and str(run["actor"]["id"]) == owner and run["actor"]["login"] == caller
            and str(run["triggering_actor"]["id"]) == owner):
        return False

    jobs = github_api(path + "/attempts/1/jobs?per_page=100")["jobs"]
    gates = [job for job in jobs if job["name"] == f"checks / Validate {sha}"]
    tags = [job for job in jobs if job["name"] == f"Tag {tag} at {sha}"]
    # The tag event can arrive while the tag job is still finishing.
    return (len(gates) == len(tags) == 1 and gates[0]["conclusion"] == "success"
            and (tags[0]["status"] == "in_progress" or tags[0]["conclusion"] == "success"))


if __name__ == "__main__":
    # Run as an isolated interpreter while importing the trusted sibling.
    try:
        passed = verified(os.environ["GITHUB_REF_NAME"], os.environ["GITHUB_SHA"],
                          os.environ["GITHUB_REPOSITORY"], os.environ["OWNER_ID"])
    except (subprocess.CalledProcessError, ValueError, KeyError, TypeError):
        print("Unable to confirm earlier checks. Running the full suite.")
        passed = False
    output(verified=str(passed).lower())
