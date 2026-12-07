#!/usr/bin/env python3
"""Update the CLI pin from stable npm and GHCR releases or sync its defaults."""

import argparse
import base64
import hashlib
import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
PIN_FILE = ROOT / "dependency-pins.json"
NPM_REGISTRY = "https://registry.npmjs.org"
PLATFORMS = ("darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64")


def version_tuple(version):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError(f"Expected a stable Codex CLI version, got {version!r}")
    return tuple(map(int, version.split(".")))


def request(url, headers=None):
    return urlopen(Request(url, headers=headers or {}), timeout=60)


def image_digest(repository, version):
    registry, _, image = repository.partition("/")
    if registry != "ghcr.io" or not image:
        raise ValueError(f"Expected a GHCR repository, got {repository!r}")
    query = urlencode({"service": registry, "scope": f"repository:{image}:pull"})
    with request(f"https://{registry}/token?{query}") as response:
        token = json.load(response)["token"]
    try:
        with request(
            f"https://{registry}/v2/{image}/manifests/{version}",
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


def npm_hash(package, version, platform):
    package_version = f"{version}-{platform}"
    package_url = f"{NPM_REGISTRY}/{package}"
    archive_name = package.rsplit("/", 1)[-1]
    archive = f"{package_url}/-/{archive_name}-{package_version}.tgz"
    with request(f"{package_url}/{package_version}") as response:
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


def replace_line(contents, pattern, line):
    contents, count = re.subn(pattern, lambda _: line, contents, flags=re.MULTILINE)
    if count != 1:
        raise ValueError(f"Expected exactly one line matching {pattern!r}")
    return contents


def derived_defaults(cli):
    version = cli["version"]
    version_tuple(version)
    repository = cli["container"]["repository"]
    digest = cli["container"]["digest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("The CLI image must have a pinned SHA-256 digest")
    for platform in PLATFORMS:
        if not re.fullmatch(r"sha256-[A-Za-z0-9+/]{43}=", cli["npm"]["checksums"][platform]):
            raise ValueError(f"Invalid npm checksum for {platform}")

    # Keep these defaults in the standalone files so Docker and Compose work
    # without a separate configuration file or a repository-specific command.
    dockerfile = ROOT / "Dockerfile"
    compose = ROOT / "examples/docker-compose.yml"
    dockerfile_text = replace_line(
        dockerfile.read_text(),
        r"^FROM \S+ AS cli$",
        f"FROM {repository}:{version}@{digest} AS cli",
    )
    return {
        dockerfile: replace_line(
            dockerfile_text,
            r"^ARG CODEX_CLI_VERSION=[^\n]*$",
            f"ARG CODEX_CLI_VERSION={version}",
        ),
        compose: replace_line(
            compose.read_text(),
            r"^    image: \S+:\$\{CODEX_CLI_VERSION:-[^}\n]+\}$",
            f"    image: {repository}:${{CODEX_CLI_VERSION:-{version}}}",
        ),
    }


def update(pins, version):
    cli = pins["packages"]["codex-cli"]
    current = cli["version"]
    if version_tuple(version) <= version_tuple(current):
        print(f"Codex CLI {current} already covers release {version}.")
        return

    digest = image_digest(cli["container"]["repository"], version)
    if digest is None:
        print(f"The companion image for Codex CLI {version} has not been published.")
        return

    package = cli["npm"]["package"]
    with ThreadPoolExecutor(max_workers=len(PLATFORMS)) as pool:
        hashes = pool.map(lambda platform: npm_hash(package, version, platform), PLATFORMS)
        cli["npm"]["checksums"].update(zip(PLATFORMS, hashes))

    cli["version"] = version
    cli["container"]["digest"] = digest
    contents = derived_defaults(cli)
    contents[PIN_FILE] = json.dumps(pins, indent=2) + "\n"
    # Resolve and validate every pin before writing any file so incomplete
    # releases cannot leave a mixed version in the update commit.
    for path, text in contents.items():
        path.write_text(text)
    print(f"Pinned Codex CLI {version} for the companion image, Compose, Nix and CI.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("version", nargs="?", help="resolve and pin a stable CLI version")
    mode.add_argument("--check", action="store_true", help="verify the derived defaults offline")
    mode.add_argument("--sync", action="store_true", help="rewrite the derived defaults offline")
    args = parser.parse_args()

    pins = json.loads(PIN_FILE.read_text())
    if args.version:
        update(pins, args.version)
        return

    contents = derived_defaults(pins["packages"]["codex-cli"])
    stale = [file for file, text in contents.items() if file.read_text() != text]
    if args.check and stale:
        paths = ", ".join(str(file.relative_to(ROOT)) for file in stale)
        parser.exit(
            1, f"CLI defaults differ from {PIN_FILE.name} in: {paths}. Run this script with --sync.\n"
        )
    for file in stale:
        file.write_text(contents[file])


if __name__ == "__main__":
    main()
