#!/usr/bin/env python3
"""Update the supported CLI pins together from stable npm and GHCR releases."""

import base64
import hashlib
import json
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
IMAGE = "ghcr.io/icoretech/codex-docker"
REGISTRY = "https://registry.npmjs.org/@openai/codex"
PLATFORMS = ("darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64")


def version_tuple(version):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError(f"Expected a stable Codex CLI version, got {version!r}")
    return tuple(map(int, version.split(".")))


def request(url, headers=None):
    return urlopen(Request(url, headers=headers or {}), timeout=60)


def image_digest(version):
    with request("https://ghcr.io/token?service=ghcr.io&scope=repository:icoretech/codex-docker:pull") as response:
        token = json.load(response)["token"]
    try:
        with request(
            f"https://ghcr.io/v2/icoretech/codex-docker/manifests/{version}",
            {
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
            },
        ) as response:
            manifest = response.read()
            digest = response.headers.get("Docker-Content-Digest")
    except HTTPError as error:
        if error.code == 404:
            return None
        raise

    calculated = f"sha256:{hashlib.sha256(manifest).hexdigest()}"
    if digest != calculated:
        raise ValueError("GHCR manifest does not match the advertised digest")

    platforms = {
        (entry["platform"]["os"], entry["platform"]["architecture"])
        for entry in json.loads(manifest)["manifests"]
        if "platform" in entry
    }
    if not {("linux", "amd64"), ("linux", "arm64")} <= platforms:
        raise ValueError("The CLI image must support both all-in-one platforms")
    return digest


def npm_hash(version, platform):
    package_version = f"{version}-{platform}"
    archive = f"{REGISTRY}/-/codex-{package_version}.tgz"
    with request(f"{REGISTRY}/{package_version}") as response:
        metadata = json.load(response)
    if metadata["version"] != package_version or metadata["dist"]["tarball"] != archive:
        raise ValueError(f"Unexpected npm package metadata for {package_version}")

    sha256 = hashlib.sha256()
    sha512 = hashlib.sha512()
    with request(archive) as response:
        while chunk := response.read(1024 * 1024):
            sha256.update(chunk)
            sha512.update(chunk)
    integrity = "sha512-" + base64.b64encode(sha512.digest()).decode()
    if integrity != metadata["dist"]["integrity"]:
        raise ValueError(f"npm integrity check failed for {package_version}")
    return "sha256-" + base64.b64encode(sha256.digest()).decode()


def replace_once(contents, old, new):
    if contents.count(old) != 1:
        raise ValueError(f"Expected exactly one occurrence of {old!r}")
    return contents.replace(old, new)


def update(version):
    fixture_path = ROOT / "test/integration/images.json"
    fixture = json.loads(fixture_path.read_text())
    supported = fixture["supported"]
    current = supported["expectedCliVersion"]
    if version_tuple(version) <= version_tuple(current):
        print(f"Codex CLI {current} already covers release {version}.")
        return

    digest = image_digest(version)
    if digest is None:
        print(f"The companion image for Codex CLI {version} has not been published.")
        return

    with ThreadPoolExecutor(max_workers=len(PLATFORMS)) as pool:
        hashes = dict(zip(PLATFORMS, pool.map(lambda platform: npm_hash(version, platform), PLATFORMS)))

    dockerfile = ROOT / "Dockerfile"
    nix_file = ROOT / "nix/codex/default.nix"
    compose = ROOT / "examples/docker-compose.yml"
    image = f"{IMAGE}:{version}"
    previous_digest = supported["digest"].split("@", 1)[1]
    contents = {
        dockerfile: replace_once(
            replace_once(
                dockerfile.read_text(),
                f"FROM {supported['image']}@{previous_digest} AS cli",
                f"FROM {image}@{digest} AS cli",
            ),
            f"ARG CODEX_CLI_VERSION={current}\n",
            f"ARG CODEX_CLI_VERSION={version}\n",
        ),
        nix_file: replace_once(nix_file.read_text(), f'version = "{current}";', f'version = "{version}";'),
        compose: replace_once(
            compose.read_text(),
            f"${{CODEX_CLI_VERSION:-{current}}}",
            f"${{CODEX_CLI_VERSION:-{version}}}",
        ),
    }
    for platform, digest_hash in hashes.items():
        pattern = rf'(npm = "{platform}";\s+hash = ")sha256-[^"]+(";)'
        contents[nix_file], count = re.subn(pattern, rf"\g<1>{digest_hash}\2", contents[nix_file])
        if count != 1:
            raise ValueError(f"Expected exactly one Nix checksum for {platform}")

    supported.update(image=image, digest=f"{IMAGE}@{digest}", expectedCliVersion=version)
    contents[fixture_path] = json.dumps(fixture, indent=2) + "\n"
    # Resolve and validate every pin before writing any file so incomplete
    # releases cannot leave a mixed version in the update commit.
    for path, text in contents.items():
        path.write_text(text)
    print(f"Pinned Codex CLI {version} for the companion image, Compose, Nix and CI.")


if __name__ == "__main__":
    update(sys.argv[1])
