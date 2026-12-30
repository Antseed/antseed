### Fixed

- Node, CLI and gateway console: the model registry is up to date with the public catalogs.
  - Many models with public weights, such as `glm-5.3` and `deepseek-v4.1-flash`, were missing the **Open weights** tag, so the filter on the Models page left them out. The tag now also comes from the public weights repository the catalogs name, not only from the wording of a description.
  - Added `arlen-1`, `hy4.1-flash`, `kimi-k3.2-flash`, `kling-v4-5-preview-reference-to-video` and `toolcall-fast`.
