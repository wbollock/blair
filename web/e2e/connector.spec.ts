import { expect, test, type Page } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { EMAIL, PASSWORD, totp } from './helpers';

// The MCP connector in a real browser (ADR-0016). Needs a server started with BLAIR_MCP_ENABLED=true,
// BLAIR_BASE_URL set to the same origin as baseURL, and a fresh data dir (SETUP_URL from its log).
// It checks what the Go tests cannot: Chromium enforcing the consent page's CSP (form-action applies
// to the redirect after the POST), and the Connected apps tab in the real UI.
const CB = 'https://claude.ai/api/mcp/auth_callback';
const H = { 'X-Requested-With': 'blair', 'Content-Type': 'application/json' };

/** Calls the API from inside the page, so cookies behave exactly as they do for a user. */
async function api(page: Page, method: string, path: string, body?: unknown) {
	return page.evaluate(
		async ({ method, path, body, H }) => {
			const r = await fetch('/api/v1' + path, { method, headers: H, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
			let data: any = null;
			try { data = await r.json(); } catch { /* no body */ }
			return { status: r.status, data };
		},
		{ method, path, body, H }
	);
}

test('connect Claude: consent in the browser, tokens, tools, then disconnect', async ({ page, browser, request }) => {
	const setupUrl = process.env.SETUP_URL;
	test.skip(!setupUrl, 'SETUP_URL not set');

	// An account with 2FA, which connecting an app requires.
	await page.goto('/');
	const token = new URL(setupUrl!).searchParams.get('token')!;
	expect((await api(page, 'POST', '/auth/setup', { token, email: EMAIL, password: PASSWORD, timezone: 'UTC' })).status).toBe(201);
	const enrol = await api(page, 'POST', '/me/2fa/totp');
	expect(enrol.status).toBe(200);
	const secret: string = enrol.data.secret;
	const first = await totp(secret);
	expect((await api(page, 'POST', '/me/2fa/totp/confirm', { code: first.code })).status).toBe(200);

	// The Connected apps tab is there because the connector is on. Opening the window is a button.
	const status = await api(page, 'GET', '/auth/status');
	expect(status.data.mcp_enabled).toBe(true);
	await page.goto('/settings?tab=apps');
	await expect(page.getByRole('heading', { name: 'Connected apps' })).toBeVisible();
	await expect(page.getByText('No apps are connected.')).toBeVisible();
	await page.getByRole('button', { name: 'Allow a new app for 10 minutes' }).click();
	await expect(page.getByText(/Open until/)).toBeVisible();

	// What claude.ai's server does: register, then send the user's browser to /authorize.
	const reg = await request.post('/oauth/register', { data: { client_name: 'Claude', redirect_uris: [CB], token_endpoint_auth_method: 'none' } });
	expect(reg.status()).toBe(201);
	const clientId: string = (await reg.json()).client_id;
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	const base = new URL(page.url()).origin;
	const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CB, state: 'abc123', code_challenge: challenge, code_challenge_method: 'S256', resource: base + '/mcp' });

	// The user's browser, fresh (no Blair session): sign in, 2FA, consent. claude.ai is stubbed.
	const ctx = await browser.newContext();
	const consent = await ctx.newPage();
	const cspErrors: string[] = [];
	consent.on('console', (m) => { if (/content security policy|refused to/i.test(m.text())) cspErrors.push(m.text()); });
	let callback: string | null = null;
	// Only the callback matters; claude.ai is never really contacted, and any other request to it is answered with a stub.
	await consent.route('https://claude.ai/**', (route) => {
		const u = route.request().url();
		if (u.startsWith(CB)) callback = u;
		return route.fulfill({ status: 200, contentType: 'text/html', body: 'stub' });
	});

	await consent.goto('/oauth/authorize?' + q);
	await expect(consent.getByRole('heading', { name: 'Connect to Blair' })).toBeVisible();
	await consent.getByLabel('Email').fill(EMAIL);
	await consent.getByLabel('Password').fill(PASSWORD);
	await consent.getByRole('button', { name: 'Sign in' }).click();
	await expect(consent.getByRole('heading', { name: 'Two-factor code' })).toBeVisible();
	const second = await totp(secret, first.step);
	await consent.getByLabel('Code', { exact: true }).fill(second.code);
	await consent.getByRole('button', { name: 'Verify' }).click();
	await expect(consent.getByRole('heading', { name: 'Allow access?' })).toBeVisible();
	await expect(consent.locator('strong', { hasText: 'Claude' }).first()).toBeVisible();
	await expect(consent.getByText('cannot delete anything')).toBeVisible();
	await consent.screenshot({ path: 'test-results/consent.png' });
	await consent.getByRole('button', { name: 'Allow' }).click();

	// The browser followed the 303 to claude.ai, which the CSP must allow.
	await expect.poll(() => callback, { timeout: 10_000 }).not.toBeNull();
	const cb = new URL(callback!);
	expect(cb.origin + cb.pathname).toBe(CB);
	expect(cb.searchParams.get('state')).toBe('abc123');
	expect(cb.searchParams.get('iss')).toBe(base);
	const code = cb.searchParams.get('code')!;
	expect(code).toMatch(/^blair_oac_/);
	expect(cspErrors, 'the browser blocked something on the consent page').toEqual([]);

	// claude.ai's server trades the code for tokens and calls the tools.
	const tok = await request.post('/oauth/token', { form: { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: CB, code_verifier: verifier } });
	expect(tok.status()).toBe(200);
	const tokens = await tok.json();
	expect(tokens.scope).toBe('tasks:read tasks:write');
	const rpc = (access: string, method: string, params?: unknown) =>
		request.post('/mcp', { headers: { Authorization: `Bearer ${access}`, Accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method, params } });
	const list = await rpc(tokens.access_token, 'tools/list');
	expect(list.status()).toBe(200);
	const names: string[] = (await list.json()).result.tools.map((t: { name: string }) => t.name).sort();
	expect(names).toHaveLength(12);
	expect(names.some((n) => /delete|remove|trash/.test(n))).toBe(false);
	const made = await rpc(tokens.access_token, 'tools/call', { name: 'create_task', arguments: { title: 'made by Claude in e2e' } });
	expect((await made.json()).result.isError).toBeUndefined();

	// The owner sees the app, and disconnecting cuts it off at once.
	await page.goto('/settings?tab=apps');
	await expect(page.locator('.line b', { hasText: 'Claude' })).toBeVisible();
	await expect(page.getByText('tasks:read, tasks:write')).toBeVisible();
	await page.getByRole('button', { name: 'Disconnect' }).click();
	await expect(page.getByText('No apps are connected.')).toBeVisible();
	expect((await rpc(tokens.access_token, 'tools/list')).status()).toBe(401);
	const again = await request.post('/oauth/token', { form: { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token } });
	expect(again.status()).toBe(400);
	await ctx.close();
});
