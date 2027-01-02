### Added

- CLI: the buyer can add a reasoning effort to Chat Completions and Responses requests that name none. Set `buyer.reasoningEffort.default` for all models and `buyer.reasoningEffort.models` for single ones (`antseed config buyer set reasoningEffort.default medium`); the running buyer picks up a change without a restart, and the desktop and the gateway use the same setting. Without it, each seller applied its own default, so the same request could get a different amount of reasoning depending on which seller served it. A request that names an effort or another reasoning control gets nothing added. A seller gets the level only when it announces a list of efforts for the service (`capabilities.reasoningEfforts`) that has exactly that level; a seller that announces no list gets no default effort. The request header `x-antseed-default-reasoning-effort: off` adds nothing to that request. Requests to and from Anthropic Messages are not changed. Off by default.

### Fixed

- CLI: a running buyer keeps its routing preferences when its config file is saved with JSON it can't read, instead of going back to the defaults.
