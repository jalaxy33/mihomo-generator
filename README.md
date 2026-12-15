# mihomo-template

Generate `config.yaml` from the public template and your private subscription URLs.
Requires Node.js 18 or newer; no npm dependencies.

## Quick start

Run without arguments in the directory where you want `config.yaml`:

```sh
node bin/generate-config.js
```

It prompts for provider names and URLs, then:

- asks for the output path (default: `./config.yaml` in the current directory)
- asks whether to save `subscriptions.json` (default: no)

By default the only file written is `./config.yaml`.

To reuse a saved `subscriptions.json` non-interactively:

```sh
node bin/generate-config.js -s subscriptions.json -o config.yaml
mihomo -t -f config.yaml
```

Deploy the generated file as described in [docs/mihomo-on-linux.md](docs/mihomo-on-linux.md), then restart mihomo.
Relative paths such as `./proxy_providers/...` resolve against mihomo's `-d` directory, not the config file path.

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
node bin/generate-config.js --check                 # validate with mihomo -t before writing
node bin/generate-config.js -s my-subs.json -o out.yaml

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

## Update

```sh
git pull --ff-only
node bin/generate-config.js --check
```

## Windows

Run the same `node` or `npm` commands in PowerShell or cmd, then copy `config.yaml` into your client's config directory or import it as a local profile and restart the client.

## Docs

- [Linux deployment](docs/mihomo-on-linux.md)
- [nftables for TUN](docs/nftables-for-tun.md)
- [learn-mihomo](https://github.com/jalaxy33/learn-mihomo)
- [Upstream config reference](https://github.com/HenryChiao/MIHOMO_YAMLS/wiki)

## Security

`subscriptions.json`, `config.yaml`, and `proxy_providers/` are gitignored and contain private subscription URLs. Do not commit them.
