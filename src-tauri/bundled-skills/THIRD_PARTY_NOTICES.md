# Third-party software bundled with Claake Code

## RLM engine

The RLM chat runs on `prime-agent` (pinned commit in `scripts/prepare-prime-sidecar.mjs`), MIT licensed. Copyright (c) 2025-2026 Prime Intellect Ltd.; the project is a port of work Copyright (c) 2025 Mario Zechner, also under MIT. Full notice: `_licenses/prime-agent-MIT.txt`, also installed as `prime/LICENSE` in the app resources.

## Skills

Each skill folder keeps its own license file when the author provided one.

| Skills | Source | License |
|---|---|---|
| `caveman`, `caveman-commit`, `caveman-compress`, `caveman-help`, `caveman-review`, `caveman-stats`, `cavecrew` | https://github.com/JuliusBrussee/caveman | Apache-2.0 (`_licenses/caveman-APACHE-2.0.txt`) |
| `hyperframes`, `hyperframes-animation`, `hyperframes-audio`, `hyperframes-cli`, `hyperframes-core`, `hyperframes-creative`, `hyperframes-keyframes`, `hyperframes-registry`, `hyperframes-studio`, `media-use` | https://github.com/heygen-com/hyperframes (Copyright 2026 HeyGen, Inc.) | Apache-2.0 (`_licenses/hyperframes-APACHE-2.0.txt`) |
| `algorithmic-art`, `brand-guidelines`, `canvas-design`, `claude-api`, `frontend-design`, `internal-comms`, `mcp-builder`, `skill-creator`, `slack-gif-creator`, `theme-factory`, `web-artifacts-builder`, `webapp-testing` | https://github.com/anthropics/skills | Apache-2.0 (`LICENSE.txt` in each folder) |

Not bundled: Anthropic's `docx`, `pdf`, `pptx` and `xlsx` skills are source-available under proprietary terms that do not allow redistribution.
