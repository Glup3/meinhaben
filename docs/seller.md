# Seller MCP server

The agent launches a dedicated stdio process using the official MCP TypeScript
SDK v2. It talks directly to PocketBase. The Astro site has no seller routes
or MCP endpoint.

## Setup

1. Back up the database and uploads before applying migrations. The backend
   needs the existing `1794300000_sellers.js` migration and marketplace hooks.
   No further migration is needed for MCP.
2. In the PocketBase dashboard create an enabled `sellers` record with a private
   email and password. Assign that seller as `owner` on any existing listings
   it should manage. Unassigned records remain outside its control.
3. On the agent host, install the repository dependencies with
   `pnpm install --frozen-lockfile` including dev dependencies for `tsx`.
4. Pass `SELLER_EMAIL`, `SELLER_PASSWORD` and `POCKETBASE_URL` to the MCP process
   through the client's secret/environment settings. Use the PocketBase HTTPS
   origin without `/api`, or `http://127.0.0.1:8090` for local development.
   If set, `POCKETBASE_INTERNAL_URL` overrides the API destination, including
   for login. Use only a trusted backend. Keep credentials out of Git, prompts,
   tool arguments and the website environment. Never supply a superuser account.

For clients that forward those environment variables, replace the checkout path
in this configuration. The equivalent command from the repo is `pnpm --silent run mcp`.

Codex loads the project-scoped entry from `.codex/config.toml`, which starts
`scripts/mcp-codex.sh`. The script decrypts seller credentials stored with
`systemd-creds` under `~/.config/meinhaben/mcp-credentials` when it starts the
MCP server. Create the credential key and encrypt source files containing the
seller email and password with:

```sh
mkdir -p ~/.config/meinhaben/mcp-credentials
chmod 700 ~/.config/meinhaben/mcp-credentials
systemd-creds setup
systemd-creds --with-key=host --name=meinhaben-seller_email encrypt /path/to/seller_email ~/.config/meinhaben/mcp-credentials/seller_email.cred
systemd-creds --with-key=host --name=meinhaben-seller_password encrypt /path/to/seller_password ~/.config/meinhaben/mcp-credentials/seller_password.cred
chmod 600 ~/.config/meinhaben/mcp-credentials/*.cred
```

Keep the credential files private and do not commit them.

```json
{
  "mcpServers": {
    "meinhaben": {
      "command": "pnpm",
      "args": ["--dir", "/absolute/path/to/meinhaben", "--silent", "run", "mcp"]
    }
  }
}
```

Use one process per seller. Each tool call authenticates or refreshes the
session. Disable the seller in PocketBase to revoke access.

## Workflow

- Use `list_categories` for category IDs and `list_listings` for owned records.
  Read a listing and its ordered photo URLs with `get_listing`.
- Use `create_listing` with a fresh 15-character lowercase alphanumeric ID,
  title, description, category ID, integer price in cents, condition and optional
  label/value details. Reusing an ID returns the existing owned record.
- Use `upload_photo` with a fresh photo ID, alt text, MIME type and raw base64
  JPEG, PNG or WebP data. Reuse the photo ID on retry. Resize before uploading
  to fit the 10 MiB limit and your client's message size. Limit 30 photos.
  **Anyone with an exact file URL can read even a draft photo.**
- Use `arrange_photos` with cover-first IDs and an explicit removal list.
  Omitted photos are preserved. Upload replacements first. Changes across
  photos are non-atomic, so read back the order and retry after interruption.
- Use `set_publication` to publish with at least one photo or return to draft.
  Use `update_listing` for partial edits and available, reserved or sold status.
  Changes to published listings are visible on the next public request.

## Verification

Run `pnpm run pb:install`, then `pnpm run test:seller`. For public website
checks, run `pnpm run build` and `pnpm run test:seller:ssr`. These tests use
a disposable loopback PocketBase and real MCP clients over stdio.
