/**
 * The agents Octomerge Connect runs, pinned: the versions Octomerge tests with this
 * release of Octomerge Connect. Octomerge Connect installs exactly these, each in a
 * folder of its own (`<config dir>/agents/<agent>/<version>/`, by default
 * under `~/.otti-connect/agents/`), and a new release of Octomerge Connect brings
 * its own. The agents a person installed themselves stay as they are; both
 * use the same sign-ins, which live in the person's home folder.
 *
 * After changing a version of an agent from npm, make its lock again
 * (`bun scripts/lock-agents.ts`): it names every package of the install.
 *
 * This file has no imports, so Octomerge's server can read it as it is to
 * show the tested versions. Its keys are the agent kinds of protocol.ts.
 */

/**
 * Where Octomerge Connect installs the agents that come from npm: npm's public
 * registry, whichever registry `npx` was pointed at to start Octomerge Connect.
 */
export const NPM_REGISTRY = "https://registry.npmjs.org";

const CLAUDE_AGENT_SDK = "0.3.354";

/**
 * Claude Code, which Octomerge Connect drives through the Claude Agent SDK. The
 * SDK's version pins Claude Code's: one of the SDK's optional packages holds
 * the Claude Code build for each platform, and npm installs the one for this
 * computer.
 */
export const CLAUDE_CODE = {
  /** Claude Code's version: the build this SDK brings (its package's `claudeCodeVersion`). */
  version: "2.1.354",
  sdkVersion: CLAUDE_AGENT_SDK,
  /**
   * The model aliases Octomerge Connect offers, and what each runs in this
   * build, as Octomerge shows it. Another build may run a newer model under
   * the same alias, so check them with every new version: the SDK's
   * `supportedModels()` names what an alias runs (`resolvedModel`).
   */
  models: { sonnet: "Sonnet 5.6", opus: "Opus 5.6" },
  /** The npm packages installed together, at exactly these versions. */
  packages: {
    "@anthropic-ai/claude-agent-sdk": CLAUDE_AGENT_SDK,
    // What Octomerge Connect loads with the SDK: Octomerge's tools as an MCP server.
    "@modelcontextprotocol/sdk": "1.32.2",
    zod: "4.6.7",
    // A peer of the SDK that Octomerge Connect doesn't load, pinned so that npm
    // doesn't add its latest version.
    "@anthropic-ai/sdk": "1.13.0",
  },
  /** About what one install downloads and takes on disk, in MB (Linux x64; the other platforms are within 10 %). */
  downloadMB: 190,
  diskMB: 450,
} as const;

/**
 * Codex: its npm package, whose optional package for this platform holds the
 * program. GPT-6.3 Astra needs Codex 0.177.0 or newer (`minimal_client_version`
 * in Codex's model catalog).
 */
export const CODEX = {
  version: "0.177.3",
  packages: { "@openai/codex": "0.177.3" },
  downloadMB: 180,
  diskMB: 450,
} as const;

/**
 * Google Antigravity's CLI (`agy`): Google's release for each platform,
 * checked against its SHA-512 before it is used, as Google's installers
 * (https://antigravity.google/cli/install.sh and install.ps1) check it
 * against their release manifest. For Linux and macOS it is an archive that
 * holds the program as `antigravity`, for Windows the program itself. Keys
 * are `<platform>-<arch>` as Node.js names them.
 *
 * The Linux archives' SHA-512 are those Google's release manifests gave for
 * 1.5.16. The manifests had moved on to 1.5.18 when the macOS archives were
 * pinned, so theirs were computed from Google's bucket (each download's MD5
 * matching the bucket's own) on 26 November 2026. The Windows programs' were
 * computed from it on 30 December 2026: their SHA-256 are the ones the
 * Windows Package Manager's community repository has for 1.5.16.
 *
 * The version stays below 1.5.25. Octomerge Connect turns agy's own file and
 * terminal tools off with a hook, and from 1.5.25 on agy lets a call through
 * when its hook fails, which it denies before (src/agents/antigravity.ts).
 */
export const ANTIGRAVITY = {
  version: "1.5.16",
  build: "5250855658717184",
  archives: {
    "linux-x64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/linux-x64/cli_linux_x64.tar.gz",
      sha512: "3dee9f26e298156db673f6ce2a0f5dfed5b30006e04ceb9809c68070e7b717587b33a3da0f8bc2eda45af81a50bc8b14c82b28ae5832bcfe3e7fd49397117b31",
    },
    "linux-arm64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/linux-arm/cli_linux_arm64.tar.gz",
      sha512: "23c193151499a4986fd5fa0d8132665cc8ffbad6cc0b3ff4fd53a2cb68abb76b149a992b836d53063443cd89add335f14d8134fb02abdcecbf6e1eaef6c53d33",
    },
    "darwin-x64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/darwin-x64/cli_mac_x64.tar.gz",
      sha512: "b3eae073ee633032e9d473cdc7725c30bdfe2e09436bc36cfb3422e7e5fa3733de9591a7f78d02362294e7bf87e345d70e5d839689e526129a6f3fc041857a05",
    },
    "darwin-arm64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/darwin-arm/cli_mac_arm64.tar.gz",
      sha512: "33f5617dc74fea606d47b2483c6d271c850c9f3c9c55b724c664c3c0d4b82100d819fbcf55714f851765f6628d4296883ac8939b4fdeb55d5e6b9ce923135d18",
    },
    "win32-x64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/windows-x64/cli_windows_x64.exe",
      sha512: "058a85911c40a0beba24d0ae4e3227ea5060388060d4746aa6b48722ff43516c16fbffe6d30e31e2c266d5b47495a7886f072cc4e0143b26eb3cd9a007578c83",
    },
    "win32-arm64": {
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-5250855658717184/windows-arm/cli_windows_arm64.exe",
      sha512: "a3d961732875eedc8cf9b946c542290616d41508ebc9144cb38787615f95b48ddfc9d3edd5bee06eaae061a0fa000a03c3db9efafcd046d90ec021ec4c54eea9",
    },
  },
  downloadMB: 100,
  diskMB: 280,
  /** Windows' programs aren't packed. */
  windows: { downloadMB: 240, diskMB: 240 },
} as const;

/** The pinned agents by kind. */
export const PINNED_AGENTS = { "claude-code": CLAUDE_CODE, codex: CODEX, antigravity: ANTIGRAVITY } as const;

/** The tested versions, as Octomerge shows them: each agent's name and version, and what drives it. */
export const TESTED_VERSIONS = [
  { kind: "claude-code", name: "Claude Code", version: CLAUDE_CODE.version, through: `the Claude Agent SDK ${CLAUDE_AGENT_SDK}` },
  { kind: "codex", name: "Codex", version: CODEX.version, through: "codex app-server" },
  { kind: "antigravity", name: "Antigravity's CLI", version: ANTIGRAVITY.version, through: "agy acp" },
] as const;
