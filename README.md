# mihomo-generator

Generate `config.yaml` from the public template and your private subscription URLs.

## Requirements

- Node.js 18 or newer

## Quick start

Run in the directory where you want `config.yaml`:

```sh
./bin/generate-config          # Linux/macOS/Git Bash
node bin/generate-config       # Windows PowerShell/cmd
```

The command is interactive. To reuse an existing `subscriptions.json`:

```sh
./bin/generate-config -s subscriptions.json -o config.yaml
```

Deploy the generated file as described in [docs/mihomo-on-linux.md](docs/mihomo-on-linux.md).

## subscriptions.json

Map provider names to subscription URLs:

```json
{
  "airport1": "https://example.com/subscription?token=xxx",
  "机场A": "https://example.com/subscription2?token=yyy"
}
```

Provider names support Unicode (for example Chinese) but not whitespace, quotes, backslashes, or `|`. Data files are written under `./proxy_providers/`.

## Options and shortcuts

```sh
./bin/generate-config --check                 # validate with mihomo -t before writing
./bin/generate-config -s my-subs.json -o out.yaml

npm run setup                                       # interactive mode (no arguments)
npm run generate                                    # use ./subscriptions.json
npm run test                                        # run tests
```

Template path defaults to the package's `templates/config.template.yaml`. Set `MIHOMO=/path/to/mihomo` if `mihomo` is not in `PATH` for `--check`.

Optional global command:

```sh
npm link
generate-mihomo-config
```

## Verify

Verify a running mihomo instance against fixed rules, groups, and egress probes:

```sh
node bin/verify-config
node bin/verify-config --offline
node bin/verify-config --quality
node bin/verify-config --deep
node bin/verify-config --json
node bin/verify-config --timeout 12000
```

Probe expectations live in `checks/verify.json`; see [docs/verification.md](docs/verification.md).

## Docs

- [Verification](docs/verification.md)
- [Linux deployment](docs/mihomo-on-linux.md)
- [nftables for TUN](docs/nftables-for-tun.md)
- [learn-mihomo](https://github.com/jalaxy33/learn-mihomo)
- [Upstream config reference](https://github.com/HenryChiao/MIHOMO_YAMLS/wiki)

## Security

`subscriptions.json`, `config.yaml`, and `proxy_providers/` are gitignored and contain private subscription URLs. Do not commit them.
