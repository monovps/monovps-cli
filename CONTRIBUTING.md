# Contributing

Use Node.js 24 and pnpm 10.33.0 for development. The test suite also needs Python 3 on a POSIX system for terminal tests and npm on `PATH` for the packed install check.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
```

The suite uses mocked API responses, checks tenant request signatures against fixed vectors, and packs and installs the binary in a temporary directory to test the stdio MCP handshake. Use synthetic credentials and fixtures in tests. Update the README when changing CLI options or MCP inputs. When bundled dependencies change, update `THIRD_PARTY_NOTICES.md` using the licenses for packages with bytes in the esbuild bundle.

Report vulnerabilities through the private contact in [SECURITY.md](SECURITY.md).
