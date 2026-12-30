### Changed

- Website: every integration guide (/integrations/<tool>/) now opens with the fastest setup: a box with the prompt to paste into a coding agent, `Set up Antseed for me: https://antseed.com/skill.md`, which installs a gateway and shows a free model answering when one is available. For the tools the skill connects by name (Claude Code, Codex, Hermes, OpenClaw, curl) the prompt names the tool; for the rest the box points to the guide's own steps. The manual steps follow unchanged.
- Website: /agents and each guide's "For agents" section show that paste line instead of the `gh skill install` command, which stays on /agents as the second option.
