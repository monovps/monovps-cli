# monovps CLI

Browse VPS plans, get quotes, and manage your monovps servers from the terminal or through a local MCP server. The installed command requires Node.js 22 or newer. Direct SSH also requires OpenSSH on your `PATH`.

## Install

```sh
npm install -g monovps
monovps --help
```

You can also run `npx monovps --help` without a global install.

## Browse and sign in

Browse the public catalog without credentials. Copy the provider, location, plan, and image identifiers from the results. Plan filters use the city code from `monovps locations`, and `--min-ram` is in MB. Use `--cursor` and `--limit` to page through results. JSON output preserves the catalog response, including pagination metadata.

```sh
monovps providers
monovps locations --provider digitalocean
monovps plans --provider digitalocean --min-cpu 2 --min-ram 2048
monovps images --provider digitalocean --json
```

Create a dashboard API key and run `monovps login`. Login checks the key and saves it in `~/.config/monovps/credentials.json` with owner-only permissions. You can also supply both `MONOVPS_API_KEY_ID` and `MONOVPS_API_SECRET` through your environment. The pair takes precedence over saved credentials. A read key can inspect resources and obtain quotes. A manage key can submit writes. `monovps logout` removes the local file. Revoke the key in the dashboard to invalidate it.

The CLI uses `https://api.monovps.com` by default. `MONOVPS_API_URL` accepts an HTTPS URL or HTTP on `localhost`. Saved credentials are tied to the API URL used at login. [Create an account](https://dash.monovps.com/signup) or [open your wallet](https://dash.monovps.com/wallet).

## Quote and manage a server

Substitute current catalog identifiers and your registered SSH key ID for the shell variables below. You can create a key entry with `monovps ssh-keys add --name laptop --public-key-file ~/.ssh/id_ed25519.pub` and find the ID with `monovps ssh-keys list`.

```sh
monovps quote --provider "$PROVIDER" --location "$LOCATION" --plan "$PLAN" --image "$IMAGE"
monovps servers create --provider "$PROVIDER" --location "$LOCATION" --plan "$PLAN" --image "$IMAGE" \
  --hostname my-server --ssh-key "$SSH_KEY_ID" --dry-run -o json
```

Review the quote for compute, minimum billing, traffic, and acceptable-use terms. To create interactively, rerun the create command with `--wait` in place of `--dry-run -o json` and approve the displayed quote. For unattended creation, supply `--yes --approve-quote "$QUOTE_FINGERPRINT"` using `quoteFingerprint` from the dry run for the same inputs, API URL, and key ID. Changes require a fresh approval. A short image alias such as `ubuntu-24.04` must resolve to one catalog entry. Use a canonical image code if it is ambiguous. `--no-ssh-key` explicitly opts out of registered keys.

```sh
monovps servers list
monovps servers ssh "$RESOURCE_ID" --user root -i ~/.ssh/id_ed25519
monovps servers delete "$RESOURCE_ID" --wait
```

`servers ssh --print` prints the OpenSSH command. OpenSSH keeps host-key verification enabled, and SSH availability can lag API readiness. Stopped servers continue to incur charges. Deletion asks you to confirm the hostname unless you pass `--yes`. A traffic settlement estimate requires separate approval with `--confirm-traffic-settlement MICROS`. The final reading can change the charge. Use `monovps servers wait "$RESOURCE_ID" --deleted` to resume waiting for provider confirmation. To resume a power operation, use `servers wait` with the task ID, action, and expected version from its receipt. A no-op task needs no expected version. `--timeout` bounds waits in seconds, with a default of 600. The operation continues independently.

Create and delete save request intent in `~/.config/monovps/pending/` before dispatch. After an ambiguous response, retry with `--idempotency-key UUID --replay` and identical inputs, credentials, and API URL. Older entries without the original image selector require the canonical code stored with the intent. A definitive first-attempt rejection requires a new UUID v4. A later error after an ambiguous attempt leaves the saved intent available for recovery.

In JSON mode the CLI writes one value to stdout. Failures include an `error` object with a code, message, and available HTTP status, correlation ID, and metadata. Wait failures can include the receipt and a command to resume. Diagnostics go to stderr. Exit codes are 0 for success, 1 for API, rate, or wait failures, 2 for usage or refusal, 3 for authentication or key scope, 4 for not found, and 5 for funds or quota. Direct SSH returns the child exit status.

### Automatic placement

```sh
monovps placements search --requirements '{"imageFamily":"debian-12","minVcpus":2}' --sort price
monovps servers create --auto --requirements '{"imageFamily":"debian-12","minVcpus":2}' \
  --hostname my-server --ssh-key "$SSH_KEY_ID" --dry-run -o json
```

`--sort` accepts `price`, `performance`, and `balanced`. To consider multiple placements, use `--max-attempts` with a value from 1 to 3. Review each returned quote before approval and use identical inputs when accepting the quote fingerprint. Automatic placement requires omitting the exact provider, plan, location, and image flags. MCP offers `search_placements` and `create_server` with `auto`, `requirements`, `sort`, and `max_attempts`.

## MCP in Codex

Install `monovps`, sign in with a read key, then add this to `~/.codex/config.toml`:

```toml
[mcp_servers.monovps]
command = "monovps"
args = ["mcp"]
```

The client must be able to launch a local stdio process. Use an absolute path for `command` if the installation directory is outside the client's `PATH`. The process can use saved credentials or receive `MONOVPS_API_KEY_ID` and `MONOVPS_API_SECRET` through its environment. Keep secrets out of the config file.

MCP starts in read-only mode. Use `find_servers` for indicative prices and `get_quote` for exact terms. To expose create, delete, power, and SSH-key writes, set `args = ["mcp", "--allow-write"]` and use a manage key. The default write approval flow requires a client that supports MCP form elicitation. For clients without forms, `--allow-agent-confirm` permits agent confirmation through tool arguments. Create requires the quote fingerprint and exact quoted price, deletion requires the hostname and any settlement amount, and power and SSH-key writes require `agent_confirmed: true`. `--bypass` allows unattended paid writes and settlement. Charges can continue after your wallet reaches zero.

After creation use `get_server` to check readiness and connect with `monovps servers ssh`. After deletion use `get_server` with `include_deleted: true` to check for `providerConfirmedAt`. For an ambiguous create or delete, keep the returned UUID and retry with `replay: true` and identical inputs. A settlement error can include the exact arguments under `meta.replay`.

## Build and test from source

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
node dist/monovps.mjs --help
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for development prerequisites and [SECURITY.md](SECURITY.md) for vulnerability reporting. This project is [MIT licensed](LICENSE). The bundle's dependency licenses are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
