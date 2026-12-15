# Deploying mihomo on Linux

This is adapted from the `learn-mihomo` notes for the generated-config workflow.
Generate `config.yaml` first; never edit the generated file directly.

## 1. Install mihomo

Example on Arch Linux (package is in the `archlinuxcn` repository):

```sh
sudo pacman -S mihomo
```

## 2. Generate and place the config

```sh
cp subscriptions.example.json subscriptions.json
# Fill in your subscription URLs in subscriptions.json
node bin/generate-config.js --check
sudo install -Dm640 config.yaml /etc/mihomo/config.yaml
```

The systemd unit loads `/etc/mihomo/config.yaml` through `LoadCredential`.

## 3. Create the systemd service if needed

```sh
systemctl cat mihomo
```

If it does not exist, copy [`../deploy/systemd/mihomo.service`](../deploy/systemd/mihomo.service)
to `/etc/systemd/system/mihomo.service`, then:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mihomo
```

## 4. Check the TUN device

```sh
ip -4 addr show
```

Look for the device name configured under `tun.device` (this template uses
`mihomo`).

## 5. Firewall

If you use nftables, allow the TUN device as shown in
[`nftables-for-tun.md`](nftables-for-tun.md).

## 6. Verify and manage

```sh
systemctl status mihomo
sudo systemctl restart mihomo
curl -I https://www.google.com
```

Management UI: <http://localhost:9090/ui/>
Set the backend to `http://127.0.0.1:9090`; leave the secret empty unless you
configured `secret` in the template.

Tips:

```sh
sudo systemctl stop mihomo
sudo systemctl disable mihomo
```

## Updating the template

```sh
git pull --ff-only
node bin/generate-config.js --check
sudo install -Dm640 config.yaml /etc/mihomo/config.yaml
sudo systemctl restart mihomo
```
