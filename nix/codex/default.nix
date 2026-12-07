{
  flake-utils,
  nixpkgs,
  ...
}:
let
  pins = builtins.fromJSON (builtins.readFile ../../dependency-pins.json);
  cli = pins.packages."codex-cli";
  npmPlatforms = {
    aarch64-darwin = "darwin-arm64";
    x86_64-darwin = "darwin-x64";
    aarch64-linux = "linux-arm64";
    x86_64-linux = "linux-x64";
  };
in
flake-utils.lib.eachSystem (builtins.attrNames npmPlatforms) (
  system:
  let
    pkgs = import nixpkgs { inherit system; };
    inherit (cli) version;
    npmPlatform = npmPlatforms.${system};
    archiveName = builtins.baseNameOf cli.npm.package;
    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/${cli.npm.package}/-/${archiveName}-${version}-${npmPlatform}.tgz";
      hash = cli.npm.checksums.${npmPlatform};
    };
  in
  {
    packages.codex =
      pkgs.runCommand "codex-${version}"
        {
          pname = "codex";
          inherit src version;
        }
        ''
          tar -xzf "$src"
          # Keep the package metadata and bundled resources beside bin for discovery.
          mkdir -p "$out"
          cp -R package/vendor/*/. "$out/"
        '';
  }
)
