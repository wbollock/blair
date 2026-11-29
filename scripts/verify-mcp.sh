#!/usr/bin/env bash
# Checks a running Blair's MCP connector from the outside. Read-only: it never registers a client,
# opens a registration window or sends a real token.
#
#   scripts/verify-mcp.sh https://blair.wboll.dev          # connector should be ON
#   scripts/verify-mcp.sh https://blair.wboll.dev --off    # connector should be OFF (404s)
set -uo pipefail
BASE="${1:?usage: verify-mcp.sh BASE_URL [--off]}"; BASE="${BASE%/}"
MODE="${2:-}"
fail=0
# A made-up OAuth-shaped token, built here so that no token-looking literal sits in the repo.
FAKE="blair_oat_$(printf 'x%.0s' $(seq 1 43))"
ok()  { printf '  ok    %s\n' "$1"; }
bad() { printf '  FAIL  %s\n' "$1"; fail=1; }
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
json()   { curl -s --max-time 15 "$@"; }
py()     { python3 -c "$1" 2>/dev/null; }

echo "Blair at $BASE"
[ "$(status "$BASE/healthz")" = 200 ] && ok "healthz" || bad "healthz is not 200"
echo "  version: $(json "$BASE/readyz" | py 'import sys,json;print(json.load(sys.stdin).get("version","?"))')"

if [ "$MODE" = "--off" ]; then
  for p in /mcp /oauth/authorize /oauth/token /oauth/register /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource/mcp; do
    s=$(status -X POST "$BASE$p"); [ "$s" = 404 ] && ok "$p is 404" || bad "$p answered $s (connector should be off)"
  done
  [ $fail = 0 ] && echo "connector is OFF, as expected" ; exit $fail
fi

pr=$(json "$BASE/.well-known/oauth-protected-resource/mcp")
[ "$(echo "$pr" | py "import sys,json;d=json.load(sys.stdin);print(d['resource']=='$BASE/mcp' and d['authorization_servers']==['$BASE'])")" = True ] \
  && ok "protected-resource metadata points at $BASE/mcp" || bad "protected-resource metadata is wrong: $pr"

as=$(json "$BASE/.well-known/oauth-authorization-server")
chk() { [ "$(echo "$as" | py "import sys,json;d=json.load(sys.stdin);print($1)")" = True ] && ok "$2" || bad "$2"; }
chk "d['issuer']=='$BASE'" "issuer is $BASE"
chk "d['code_challenge_methods_supported']==['S256']" "PKCE: S256 only"
chk "d['token_endpoint_auth_methods_supported']==['none']" "public clients only"
chk "d['scopes_supported']==['tasks:read','tasks:write']" "scopes: tasks:read and tasks:write only (no delete)"
chk "d['grant_types_supported']==['authorization_code','refresh_token']" "grants: authorization_code and refresh_token"
chk "all(d[k].startswith('$BASE/oauth/') for k in ('authorization_endpoint','token_endpoint','registration_endpoint','revocation_endpoint'))" "endpoints are under $BASE/oauth/"

hdr=$(curl -s -D - -o /dev/null --max-time 15 -X POST -H 'Content-Type: application/json' -d '{}' "$BASE/mcp")
echo "$hdr" | head -1 | grep -q ' 401' && ok "/mcp without a token is 401" || bad "/mcp without a token: $(echo "$hdr" | head -1)"
echo "$hdr" | grep -i '^www-authenticate:' | grep -q "resource_metadata=\"$BASE/.well-known/oauth-protected-resource/mcp\"" \
  && ok "401 carries resource_metadata" || bad "401 has no usable resource_metadata"

s=$(status -X POST "$BASE/mcp" -H "Authorization: Bearer $FAKE" -H 'Content-Type: application/json' -d '{}')
[ "$s" = 401 ] && ok "/mcp with a made-up token is 401" || bad "/mcp with a made-up token: $s"

s=$(status "$BASE/api/v1/tasks" -H "Authorization: Bearer $FAKE")
[ "$s" = 403 ] && ok "an OAuth token is refused by the REST API (403)" || bad "REST API with an OAuth token: $s (want 403)"

reg=$(json -X POST "$BASE/oauth/register" -H 'Content-Type: application/json' -d '{"redirect_uris":["https://evil.example/cb"]}')
[ "$(echo "$reg" | py "import sys,json;print(json.load(sys.stdin)['error']=='invalid_redirect_uri')")" = True ] \
  && ok "registration rejects a foreign redirect URI" || bad "registration with a foreign redirect: $reg"

s=$(status "$BASE/oauth/authorize"); [ "$s" = 400 ] && ok "/oauth/authorize answers (400 without parameters)" || bad "/oauth/authorize: $s"
csp=$(curl -s -D - -o /dev/null --max-time 15 "$BASE/oauth/authorize" | grep -i '^content-security-policy:')
echo "$csp" | grep -q "frame-ancestors 'none'" && ok "sign-in page forbids framing" || bad "sign-in page has no frame-ancestors 'none'"

if [ $fail = 0 ]; then echo "all checks passed"; else echo "SOME CHECKS FAILED"; fi
exit $fail
