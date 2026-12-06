{
  flake-utils,
  nixpkgs,
  ...
}:
let
  systems = [
    "aarch64-darwin"
    "x86_64-darwin"
    "aarch64-linux"
    "x86_64-linux"
  ];
in
flake-utils.lib.eachSystem systems (
  system:
  let
    pkgs = import nixpkgs { inherit system; };
    version = "0.174.0";
    platform =
      {
        aarch64-darwin = {
          npm = "darwin-arm64";
          hash = "sha256-5aG2eyELEuGenEsubUcYkAvxHCgH6JP1DhjH/skwxUM=";
        };
        x86_64-darwin = {
          npm = "darwin-x64";
          hash = "sha256-yE87hVwrKC+YgwlEura/Jq+JvMRG4pbDhPIcS/4PGks=";
        };
        aarch64-linux = {
          npm = "linux-arm64";
          hash = "sha256-8x42hyJq2IG3RtrgDYOYwAiDxpTGm1+Gcrzx7wU0tPI=";
        };
        x86_64-linux = {
          npm = "linux-x64";
          hash = "sha256-jlyOFTJsN3qT5PxxMSDf48O7DylYLsidBTrIw2+ykFI=";
        };
      }
      .${system};
    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@openai/codex/-/codex-${version}-${platform.npm}.tgz";
      hash = platform.hash;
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
