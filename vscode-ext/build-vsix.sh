#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_FILE="${1:-$SCRIPT_DIR/agent-huddle.vsix}"
OUT_DIR="$(dirname "$OUT_FILE")"

command -v node >/dev/null 2>&1 || { echo "Error: node is required" >&2; exit 1; }
command -v zip >/dev/null 2>&1 || { echo "Error: zip is required" >&2; exit 1; }

STAGE_DIR="$(mktemp -d)"
TMP_VSIX="$STAGE_DIR/package.vsix"
trap 'rm -rf "$STAGE_DIR"' EXIT

mkdir -p "$STAGE_DIR/extension" "$OUT_DIR"

cp "$SCRIPT_DIR/package.json" "$STAGE_DIR/extension/package.json"
cp "$SCRIPT_DIR/extension.js" "$STAGE_DIR/extension/extension.js"
cp "$SCRIPT_DIR/README.md" "$STAGE_DIR/extension/README.md"

node - "$SCRIPT_DIR/package.json" "$STAGE_DIR" <<'EOF'
const fs = require("fs");
const path = require("path");

const pkgPath = process.argv[2];
const stageDir = process.argv[3];
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

function xmlEscape(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const id = xmlEscape(pkg.name || "agent-huddle");
const version = xmlEscape(pkg.version || "0.3.0");
const publisher = xmlEscape(pkg.publisher || "agent-huddle");
const displayName = xmlEscape(pkg.displayName || "Agent Huddle helper");
const description = xmlEscape(pkg.description || "");
const engine = xmlEscape((pkg.engines && pkg.engines.vscode) || "^1.90.0");
const rawRepoUrl =
  typeof pkg.repository === "string"
    ? pkg.repository
    : (pkg.repository && pkg.repository.url) || "https://github.com/helloaiwithalex-oss/agent-huddle";
const repoBase = rawRepoUrl.replace(/\.git$/i, "");
const repoGit = xmlEscape(repoBase + ".git");
const repoIssues = xmlEscape(repoBase + "/issues");
const repoReadme = xmlEscape(repoBase + "#readme");

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".json" ContentType="application/json"/><Default Extension=".md" ContentType="text/markdown"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
`;

const manifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${id}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Tags></Tags>
    <Categories></Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${repoGit}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="${repoGit}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${repoGit}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${repoIssues}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${repoReadme}" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
`;

fs.writeFileSync(path.join(stageDir, "[Content_Types].xml"), contentTypesXml, "utf8");
fs.writeFileSync(path.join(stageDir, "extension.vsixmanifest"), manifestXml, "utf8");
EOF

(
  cd "$STAGE_DIR"
  zip -q "$TMP_VSIX" '[Content_Types].xml' extension.vsixmanifest extension/package.json extension/extension.js extension/README.md
)

mv -f "$TMP_VSIX" "$OUT_FILE"
echo "Built VSIX: $OUT_FILE"
