#!/bin/bash
set -e

CONFIG_DIR="/etc/asterisk"
CUSTOM_DIR="/etc/asterisk/custom"

echo "=== Blake Bridge Asterisk Container Starting ==="

# Detect public IP at startup
PUBLIC_IP=$(wget -qO- --timeout=5 https://api.ipify.org 2>/dev/null || echo "${MAC_MINI_LAN_IP}")
echo "  Detected public IP: ${PUBLIC_IP}"

# Template only our specific env vars into Asterisk config files
# We use __VAR__ placeholders to avoid colliding with Asterisk's ${VAR} syntax
template_config() {
    local src="$1"
    local dest="$2"
    sed \
        -e "s|__VOIPMS_SERVER__|${VOIPMS_SERVER}|g" \
        -e "s|__VOIPMS_USERNAME__|${VOIPMS_USERNAME}|g" \
        -e "s|__VOIPMS_PASSWORD__|${VOIPMS_PASSWORD}|g" \
        -e "s|__MAC_MINI_LAN_IP__|${MAC_MINI_LAN_IP}|g" \
        -e "s|__PUBLIC_IP__|${PUBLIC_IP}|g" \
        -e "s|__BRIDGE_PIN__|${BRIDGE_PIN}|g" \
        -e "s|__AUDIOSOCKET_UUID__|${AUDIOSOCKET_UUID}|g" \
        -e "s|__AUDIOSOCKET_LISTEN_PORT__|${AUDIOSOCKET_LISTEN_PORT}|g" \
        "$src" > "$dest"
    echo "  Templated $(basename "$src")"
}

# Template all custom config files into /etc/asterisk
for conf_file in "$CUSTOM_DIR"/*.conf; do
    [ -f "$conf_file" ] || continue
    template_config "$conf_file" "$CONFIG_DIR/$(basename "$conf_file")"
done

# Copy AGI scripts
if [ -d "$CUSTOM_DIR/agi-bin" ]; then
    cp -r "$CUSTOM_DIR/agi-bin/"* /var/lib/asterisk/agi-bin/ 2>/dev/null || true
    chmod +x /var/lib/asterisk/agi-bin/* 2>/dev/null || true
fi

echo "=== Configuration templated, starting Asterisk ==="

exec "$@"
