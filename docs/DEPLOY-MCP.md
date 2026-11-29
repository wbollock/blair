# Turning on the MCP connector (blair.wboll.dev)

For the one deployment described in CLAUDE.md: source in `~/repos/blair`, container from
`~/docker/blair/docker-compose.yml`, Caddy in front. Design and risks: [ADR-0016](adr/0016-mcp-connector-oauth.md).

## What changes

- One line in the compose environment: `BLAIR_MCP_ENABLED: 'true'`. Everything else stays.
- The image has to be rebuilt from `main` after the PR merges, because the connector is new code.
- Caddy needs nothing: `blair.wboll.dev { reverse_proxy 127.0.0.1:8072 }` already forwards `/mcp`,
  `/oauth/*` and `/.well-known/*`.
- Two new database migrations (`00005`, `00006`) run on start. Blair takes its own backup first.
- Existing API tokens that can write tasks gain `tasks:delete` so nothing breaks. Rotate them to
  narrower scopes when you like.

## Before merging

CI on the PR must be green: `check`, `security` (govulncheck, npm audit, gitleaks), `image`, and
`e2e-connector` (the consent flow in a real Chromium).

## Deploy (after the merge)

```sh
# 1. Safety copy of the database: a consistent snapshot into ~/docker/blair/data/backups/.
#    (Blair also takes one itself before it applies the new migrations.)
docker exec blair /blair backup

# 2. Pull main and rebuild the image (the same command as the header of the compose file,
#    plus the version label).
cd ~/repos/blair && git pull
docker build --build-arg VERSION=$(git describe --always --dirty) -t blair:latest .

# 3. Restart. The compose file already has BLAIR_MCP_ENABLED: 'true'.
cd ~/docker/blair && docker compose up -d

# 4. Check it from outside, the way Claude will see it.
~/repos/blair/scripts/verify-mcp.sh https://blair.wboll.dev
```

`verify-mcp.sh` is read-only. It confirms the OAuth metadata, S256-only PKCE, that scopes cannot
include delete, that `/mcp` answers 401 with `resource_metadata`, that an OAuth token is refused by
the REST API, and that registration rejects a foreign redirect. Every line must say `ok`.

Check the container started cleanly: `docker logs blair --since 2m` should show migrations applied
and no errors.

## Connect Claude

1. In Blair: Settings → Security, turn on 2FA if it is not already (connecting requires it).
2. Settings → Connected apps → **Allow a new app for 10 minutes**.
3. Within those ten minutes, in claude.ai: Settings → Connectors → Add custom connector →
   `https://blair.wboll.dev/mcp`.
4. Claude opens Blair's sign-in page. Check the app name, sign in with your password, enter the 2FA
   code, and choose **Allow**.
5. Try it: ask Claude to list today's tasks, then to add one. Both should work. Asking it to delete a
   task should fail, because there is no such tool.

If step 3 says registration failed, the window had closed or was already used (one registration per
window): open it again and retry.

## Turn it off or roll back

- Disconnect one app: Settings → Connected apps → Disconnect (takes effect immediately).
- Switch the connector off: remove `BLAIR_MCP_ENABLED` from the compose file and
  `docker compose up -d`. `/mcp` and `/oauth/*` return 404; the Connected apps tab disappears.
  Existing grants stay dormant and can be revoked later.
- Go back to the old version: restore `docker-compose.yml.pre-mcp`, check out the previous commit in
  `~/repos/blair`, rebuild, `docker compose up -d`. The migrations are additive; the old binary ignores
  the new tables. If the database must be rolled back, use the copy from step 1.

## Watching it

Alerts and the full metric list are in [OBSERVABILITY.md](OBSERVABILITY.md). The ones that matter:
any `oauth.refresh_reuse` or `oauth.code_reuse` (a token was replayed, the grant is already revoked),
a burst of `login_failure`, `mfa_failure` or `unauthorized`, and any `owner_mismatch`.

## Optional extra lock

`BLAIR_MCP_ALLOWED_CIDRS` (or `blair serve --mcp-allowed-cidrs`) can limit `/mcp` and the token
endpoints to Anthropic's outbound ranges. It is off by default on purpose: Anthropic publishes its
ranges (`160.79.104.0/21`, `153.61.208.0/20` when last read) but says only that they will not change
without notice, so a stale list would silently break the connector.
