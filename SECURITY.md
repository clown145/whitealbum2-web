# Security and privacy

Report a suspected security issue privately through GitHub security advisories when available. If private reporting is unavailable, open a minimal issue asking for a private channel. Share the browser and site version, a redacted error, and the shortest steps needed to reproduce it. Keep credentials, cookies, game assets, saves, and private logs out of public reports.

The browser reads game resources in HTTP byte ranges from the configured origin. With the loopback server, the resources stay on the local machine. The browser validates response ranges, object identity, and lengths before handing bytes to the game. It may cache resource ranges on the current site.

Local saves and game settings use origin-private storage (OPFS), scoped to the browser profile and site. A page on a different protocol, hostname, or port gets a separate storage area. A ZIP export from the launcher's save manager can be used to move saves between origins.

Cloud saves are optional. On a deployment that enables them, GitHub verification links the account. Once the player enables synchronization for local saves, eligible save files and their version history are stored by the site operator in private R2. Account, session, and version metadata are stored in D1. The operator controls the deployment, credentials, and storage. See the [cloud save documentation](docs/WEB_GAME.md#可选云存档).
