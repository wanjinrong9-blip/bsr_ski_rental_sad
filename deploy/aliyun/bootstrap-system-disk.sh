#!/usr/bin/env bash
# First-install preparation only. No business accounts, database, DNS, firewall or live site changes.
set +x
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage:
  bash bootstrap-system-disk.sh preflight [--domain bsrski.cn]
  sudo bash bootstrap-system-disk.sh prepare --commit <40-hex-public-commit> [--domain bsrski.cn] [--node-version v24.x.y]

prepare installs dependencies and disabled BSR configuration on Ubuntu 24.04.
It refuses existing BSR paths and never initializes accounts, enables a BSR site,
starts the application, changes firewall/DNS, or requests a certificate.
Node defaults to the current official latest-v24.x release, verified by SHA-256.
EOF
}
die() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }
command_name=${1:-}
if [[ "$command_name" == --help || "$command_name" == -h ]]; then usage; exit 0; fi
[[ "$command_name" == preflight || "$command_name" == prepare ]] || { usage; exit 2; }
shift
domain=bsrski.cn
commit=
node_version=
while (($#)); do
  [[ $# -ge 2 ]] || die 'Option requires a value.'
  case "$1" in
    --domain) domain=$2 ;;
    --commit) commit=$2 ;;
    --node-version) node_version=$2 ;;
    *) die 'Unknown option.' ;;
  esac
  shift 2
done
[[ ${#domain} -le 253 && "$domain" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*bsrski\.cn$ ]] || die 'Use bsrski.cn or a lowercase subdomain.'
[[ -z "$commit" || "$commit" =~ ^[a-f0-9]{40}$ ]] || die 'Commit must be a full lowercase 40-character SHA.'
[[ -z "$node_version" || "$node_version" =~ ^v24\.[0-9]+\.[0-9]+$ ]] || die 'Node version must be v24.x.y.'
[[ -r /etc/os-release ]] || die 'Ubuntu 24.04 is required.'
# shellcheck disable=SC1091
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]] || die 'Ubuntu 24.04 is required.'
case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die 'Only x64/arm64 are supported.' ;; esac

printf 'Ubuntu=%s architecture=%s domain=%s\n' "$VERSION_ID" "$arch" "$domain"
df -h / /tmp
free -h
printf '\nExisting HTTP/HTTPS and application listeners (read-only):\n'
ss -lnt '( sport = :80 or sport = :443 or sport = :4175 )'
printf '\nExisting Nginx state (read-only):\n'
systemctl is-active nginx.service || true
if [[ "$command_name" == preflight ]]; then
  printf '\nPreflight only: nothing installed, created or enabled. Resource figures require operator review.\n'
  exit 0
fi

[[ $EUID -eq 0 ]] || die 'prepare must run as root.'
[[ -n "$commit" ]] || die 'prepare requires --commit with an approved public commit.'
command -v flock >/dev/null || die 'flock is required.'
exec 9>/run/lock/bsr-bootstrap.lock
flock -n 9 || die 'Another BSR preparation is running.'

http_site="/etc/nginx/sites-available/bsr-http-$domain"
https_site="/etc/nginx/sites-available/bsr-https-$domain"
unit=/etc/systemd/system/bsr-showcase-system-disk.service
hook=/etc/letsencrypt/renewal-hooks/deploy/bsr-nginx-reload
for path in /opt/bsr /etc/bsr /var/lib/bsr /var/lib/bsr-acme "$http_site" "$https_site" "$unit" "$hook"; do
  [[ ! -e "$path" && ! -L "$path" ]] || die 'A managed BSR path already exists; inspect it instead of overwriting.'
done
if systemctl is-active --quiet bsr-showcase-system-disk.service; then die 'BSR is already running.'; fi
if getent passwd bsr >/dev/null; then die 'The bsr account already exists; review its ownership before installing.'; fi
if getent group bsr >/dev/null; then die 'The bsr group already exists; review it before installing.'; fi
if [[ -d /etc/nginx ]] && grep -RqsE "server_name[[:space:]][^;]*${domain//./\\.}([[:space:];]|$)" /etc/nginx; then
  die 'An Nginx configuration already mentions the domain; review the existing site.'
fi

# Prevent first-install package scripts from starting the default Nginx site.
# Existing Nginx services, startup policies and sites are never masked or disabled.
nginx_mask_created=0
work_dir=
cleanup() {
  if [[ "$nginx_mask_created" == 1 ]]; then
    systemctl disable nginx.service >/dev/null 2>&1 || true
    systemctl unmask --runtime nginx.service >/dev/null
  fi
  if [[ -n "$work_dir" && "$work_dir" == /tmp/bsr-prepare.* ]]; then
    rm -f -- "$work_dir/SHASUMS256.txt" "$work_dir/node.tar.xz"
    rmdir -- "$work_dir" 2>/dev/null || true
  fi
}
trap cleanup EXIT
if ! dpkg-query -W -f='${Status}' nginx 2>/dev/null | grep -qx 'install ok installed'; then
  [[ ! -e /usr/sbin/nginx && ! -e /etc/systemd/system/nginx.service && ! -L /etc/systemd/system/nginx.service && ! -e /run/systemd/system/nginx.service && ! -L /run/systemd/system/nginx.service ]] || die 'Unmanaged or masked Nginx installation exists; review it first.'
  systemctl mask --runtime nginx.service >/dev/null
  nginx_mask_created=1
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-upgrade ca-certificates curl git xz-utils nginx certbot
if [[ "$nginx_mask_created" == 1 ]]; then
  systemctl disable nginx.service >/dev/null
  systemctl unmask --runtime nginx.service >/dev/null
  nginx_mask_created=0
fi

install -d -m 0755 /opt/bsr /opt/bsr/releases /opt/bsr/node
work_dir=$(mktemp -d /tmp/bsr-prepare.XXXXXX)
node_dist=${node_version:-latest-v24.x}
curl --proto '=https' --tlsv1.2 --fail --silent --show-error \
  "https://nodejs.org/dist/$node_dist/SHASUMS256.txt" -o "$work_dir/SHASUMS256.txt"
archive=$(awk -v arch="$arch" '$2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") { print $2; n++ } END { if (n != 1) exit 1 }' "$work_dir/SHASUMS256.txt") || die 'Official Node checksum entry is missing or ambiguous.'
node_version=${archive#node-}
node_version=${node_version%-linux-*}
curl --proto '=https' --tlsv1.2 --fail --silent --show-error \
  "https://nodejs.org/dist/$node_version/$archive" -o "$work_dir/node.tar.xz"
expected=$(awk -v file="$archive" '$2 == file { print $1 }' "$work_dir/SHASUMS256.txt")
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || die 'Invalid official Node checksum.'
printf '%s  %s\n' "$expected" "$work_dir/node.tar.xz" | sha256sum --check --status || die 'Node checksum verification failed.'
tar -xJf "$work_dir/node.tar.xz" --strip-components=1 -C /opt/bsr/node
node=/opt/bsr/node/bin/node
[[ "$($node --version)" == "$node_version" ]] || die 'Installed Node version mismatch.'

release="/opt/bsr/releases/$commit"
install -d -m 0755 "$release"
git -C "$release" init --quiet
git -C "$release" remote add origin https://github.com/wanjinrong9-blip/bsr_ski_rental_sad.git
git -C "$release" fetch --quiet --depth 1 origin "$commit"
git -C "$release" checkout --quiet --detach "$commit"
[[ "$(git -C "$release" rev-parse HEAD)" == "$commit" ]] || die 'Checked-out commit mismatch.'
[[ -f "$release/tools/render-showcase-system-disk.mjs" && -f "$release/src/server.mjs" ]] || die 'Approved commit lacks the expected deployment sources.'
chmod -R a+rX,go-w "$release"
ln -s "$release" /opt/bsr/app
useradd --system --user-group --home-dir /var/lib/bsr --shell /usr/sbin/nologin bsr
install -d -m 0700 -o bsr -g bsr /var/lib/bsr /var/lib/bsr/data /var/lib/bsr/backups
install -d -m 0700 /etc/bsr /etc/bsr/tls
"$node" "$release/tools/render-showcase-system-disk.mjs" render --domain "$domain" --output-dir /etc/bsr/generated
"$node" "$release/tools/render-showcase-system-disk.mjs" check --domain "$domain" --output-dir /etc/bsr/generated
install -m 0600 /etc/bsr/generated/showcase-system-disk.env /etc/bsr/showcase-system-disk.env
install -m 0600 /etc/bsr/generated/proxy-secret-showcase.conf /etc/bsr/proxy-secret-showcase.conf
ln -s "/etc/letsencrypt/live/$domain/fullchain.pem" /etc/bsr/tls/fullchain.pem
ln -s "/etc/letsencrypt/live/$domain/privkey.pem" /etc/bsr/tls/privkey.pem

install -d -m 0755 /etc/nginx/sites-available /etc/nginx/sites-enabled /var/lib/bsr-acme /var/lib/bsr-acme/.well-known /var/lib/bsr-acme/.well-known/acme-challenge
install -m 0644 /etc/bsr/generated/nginx-showcase.conf "$https_site"
http_names=$domain
if [[ "$domain" == bsrski.cn ]]; then
  http_names='bsrski.cn www.bsrski.cn'
  cat >> "$https_site" <<'EOF'

# Certificate must cover both bsrski.cn and www.bsrski.cn.
server {
    listen 443 ssl;
    server_name www.bsrski.cn;
    ssl_certificate /etc/bsr/tls/fullchain.pem;
    ssl_certificate_key /etc/bsr/tls/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    return 301 https://bsrski.cn$request_uri;
}
EOF
fi
cat > "$http_site" <<EOF
# BSR ACME and HTTPS redirect; initially not enabled.
server {
    listen 80;
    listen [::]:80;
    server_name $http_names;
    location ^~ /.well-known/acme-challenge/ {
        root /var/lib/bsr-acme;
        default_type text/plain;
        try_files \$uri =404;
    }
    location / { return 301 https://$domain\$request_uri; }
}
EOF
chmod 0644 "$http_site"
sed 's|ExecStart=/usr/bin/node |ExecStart=/opt/bsr/node/bin/node |' \
  "$release/deploy/aliyun/bsr-showcase-system-disk.service.template" > "$unit"
chmod 0644 "$unit"
install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
cat > "$hook" <<'EOF'
#!/bin/sh
set -eu
/usr/sbin/nginx -t
/usr/bin/systemctl reload nginx.service
EOF
chmod 0755 "$hook"
systemd-analyze verify "$unit"
systemctl daemon-reload
printf '\nPrepared commit=%s Node=%s domain=%s\n' "$commit" "$node_version" "$domain"
printf 'Business accounts/database are NOT initialized; BSR service and both sites are NOT enabled.\n'
printf 'Next: initialize isolated SHOWCASE privately, verify off-host recovery/capacity, DNS and ACME certificate; then validate and enable this BSR site.\n'
printf 'Private runtime configuration: /etc/bsr/showcase-system-disk.env (do not print or publish).\n'
