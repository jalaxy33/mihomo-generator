# Allow the TUN device in nftables

## Check the TUN device

```sh
ip -4 addr show
```

Find the device name configured under `tun.device` in the template
(`mihomo` by default).

## Edit firewall rules

```sh
sudo vim /etc/nftables.conf
```

Add the device to the existing `input` and `forward` chains:

```conf
# Match the tun.device value in config.template.yaml
define mihomo_if = "mihomo"

table inet filter {
  chain input {
    # ... existing rules ...

    # mihomo TUN
    iifname $mihomo_if accept
  }

  chain forward {
    # ... existing rules ...

    # mihomo TUN
    iifname $mihomo_if accept
    oifname $mihomo_if accept
  }
}
```

## Validate and apply

```sh
sudo nft -c -f /etc/nftables.conf
sudo systemctl restart nftables
```
