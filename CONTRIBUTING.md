# Contributing

Read [AGENTS.md](AGENTS.md), the [porting contract](config/porting_contract.json), and the [browser architecture](docs/WEB_ARCHITECTURE.md) before changing code.

- Browser, Android, and Windows AOT hosts compile the same static game source set. Put OS, input, audio, files, and presentation behavior in host adapters. Keep the retained experimental native migration independent of generated functions and guest runtime state.
- Use existing generated C++/CFG and authorized cached inputs. The documented Main recovery workflow requires explicit authorization for the matching local image. Daily browser builds reuse the prepared inputs. Unknown targets and unsupported behavior remain explicit.
- Run one below-normal-priority build or bounded check at a time. Use synthetic fixtures where possible. The authorized browser startup check observes logs, counters, and resource requests. Game UI interaction and screen access remain under user control.
- Run the relevant checks in the [browser build guide](docs/WEB_BUILD.md). Report the environment and scope separately for component checks, startup observations, and user-run gameplay or device results.
- Keep original files, game-derived outputs, private analysis, caches, logs, credentials, and saves outside commits. Preserve dependency licenses and provenance. Check staged paths before committing. Follow the branch's push authorization in [AGENTS.md](AGENTS.md).

Describe the concrete trigger, behavior, and verification in pull requests. Contributions to newly authored project files use the root MIT license.
