#!/usr/bin/env bash
# Sets up one Lyr VPN node (docs/lyr-vpn.md §3 and §8b) on a fresh Ubuntu 24.04 VPS, run as root:
#
#   LYR_VPN_API=https://<vpn api> JOIN_CODE=lyrvpn-... ADMIN_IP=<your ip> bash node-setup.sh
#
# Get JOIN_CODE from Lyrcloud admin → VPN → Add node (one use, 24 hours). It also works as cloud-init
# user data with the three variables exported at the top. Installs WireGuard, nftables, Unbound (private
# DNS, no query logs) and the agent, then registers the node. Run again safely to update the agent.
set -euo pipefail

: "${LYR_VPN_API:?set LYR_VPN_API}"
: "${JOIN_CODE:?set JOIN_CODE}"
ADMIN_IP="${ADMIN_IP:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq wireguard-tools nftables unbound nodejs openssl curl
NIC="$(ip -o -4 route show to default | awk '{print $5; exit}')"

# ---- WireGuard: the node is 10.66.0.1 / fd66::1; peers come from the agent.
install -d -m 700 /etc/wireguard /etc/lyr-vpn
[ -s /etc/wireguard/wg0.key ] || (umask 077; wg genkey > /etc/wireguard/wg0.key)
cat > /etc/wireguard/wg0.conf <<EOF
[Interface]
Address = 10.66.0.1/16, fd66::1/64
ListenPort = 51820
PostUp = wg set %i private-key /etc/wireguard/wg0.key
EOF
chmod 600 /etc/wireguard/wg0.conf

cat > /etc/sysctl.d/90-lyr-vpn.conf <<EOF
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
EOF
sysctl --system -q

# ---- The Lyr Browser proxy's certificate (self-signed: browsers check it against the fingerprint the
# node registers with the VPN API, so no domain or public CA is needed).
if [ ! -s /etc/lyr-vpn/proxy.crt ]; then
  PUBLIC_IP="$(curl -s --max-time 10 https://checkip.amazonaws.com || true)"
  SAN="DNS:lyr-vpn-node"; [ -n "$PUBLIC_IP" ] && SAN="$SAN,IP:$PUBLIC_IP"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -keyout /etc/lyr-vpn/proxy.key -out /etc/lyr-vpn/proxy.crt -subj "/CN=Lyr VPN node" -addext "subjectAltName=$SAN" 2>/dev/null
  chmod 600 /etc/lyr-vpn/proxy.key
fi

# ---- Firewall: only WireGuard (and SSH from the admin) in; clients reach the internet and the node's DNS,
# never each other, private networks or port 25. slow4/slow6 hold peers over fair use (the agent fills them).
SSH_RULE='tcp dport 22 accept'
[ -n "$ADMIN_IP" ] && SSH_RULE="ip saddr $ADMIN_IP tcp dport 22 accept"
cat > /etc/nftables.conf <<EOF
#!/usr/sbin/nft -f
flush ruleset
table inet lyrvpn {
  set slow4 { type ipv4_addr; }
  set slow6 { type ipv6_addr; }
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iif lo accept
    meta l4proto { icmp, ipv6-icmp } accept
    udp dport 51820 accept
    tcp dport 443 accept
    $SSH_RULE
    iifname "wg0" udp dport 53 accept
    iifname "wg0" tcp dport 53 accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
    oifname "wg0" ip daddr @slow4 meter slow4m { ip daddr limit rate over 2 mbytes/second } drop
    oifname "wg0" ip6 daddr @slow6 meter slow6m { ip6 daddr limit rate over 2 mbytes/second } drop
    ct state established,related accept
    iifname "wg0" oifname "wg0" drop
    iifname "wg0" tcp dport 25 drop
    iifname "wg0" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } drop
    iifname "wg0" ip6 daddr { fc00::/7, fe80::/10 } drop
    iifname "wg0" ct state new meter new4 { ip saddr limit rate over 50/second burst 200 packets } drop
    iifname "wg0" ct state new meter new6 { ip6 saddr limit rate over 50/second burst 200 packets } drop
    iifname "wg0" oifname "$NIC" accept
  }
}
table inet lyrvpn_nat {
  chain postrouting {
    type nat hook postrouting priority 100;
    oifname "$NIC" ip saddr 10.66.0.0/16 masquerade
    oifname "$NIC" ip6 saddr fd66::/64 masquerade
  }
}
EOF
systemctl enable --now wg-quick@wg0
systemctl enable nftables && nft -f /etc/nftables.conf

# ---- Unbound: answers clients on the tunnel only, no query logs.
cat > /etc/unbound/unbound.conf.d/lyr-vpn.conf <<EOF
server:
  interface: 10.66.0.1
  interface: fd66::1
  access-control: 10.66.0.0/16 allow
  access-control: fd66::/64 allow
  verbosity: 0
  log-queries: no
  log-replies: no
  hide-identity: yes
  hide-version: yes
  qname-minimisation: yes
  ip-freebind: yes
EOF
systemctl restart unbound

# ---- No traffic logs: keep the journal small and in memory only.
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=volatile\nRuntimeMaxUse=32M\n' > /etc/systemd/journald.conf.d/lyr-vpn.conf
systemctl restart systemd-journald

# ---- The agent.
install -m 755 "$HERE/lyr-vpn-agent.mjs" /usr/local/lib/lyr-vpn-agent.mjs
[ -s /etc/lyr-vpn/agent.json ] || node /usr/local/lib/lyr-vpn-agent.mjs join "$LYR_VPN_API" "$JOIN_CODE"
cat > /etc/systemd/system/lyr-vpn-agent.service <<EOF
[Unit]
Description=Lyr VPN node agent
After=network-online.target wg-quick@wg0.service
Wants=network-online.target

[Service]
ExecStart=/usr/bin/node /usr/local/lib/lyr-vpn-agent.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now lyr-vpn-agent
systemctl restart lyr-vpn-agent
echo "Lyr VPN node ready: $(node -p 'require("/etc/lyr-vpn/agent.json").nodeId')"
