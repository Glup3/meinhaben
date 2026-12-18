#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project_dir=$(dirname -- "$script_dir")
credential_dir="${XDG_CONFIG_HOME:-$HOME/.config}/meinhaben/mcp-credentials"

SELLER_EMAIL=$(systemd-creds --with-key=host --name=meinhaben-seller_email decrypt "$credential_dir/seller_email.cred" -)
SELLER_PASSWORD=$(systemd-creds --with-key=host --name=meinhaben-seller_password decrypt "$credential_dir/seller_password.cred" -)

export SELLER_EMAIL SELLER_PASSWORD
export POCKETBASE_URL="https://meinhaben-admin.ditto.glup3.dev"

cd "$project_dir"
exec pnpm --silent run mcp
