#!/usr/bin/env node
// One-shot Google Calendar OAuth helper: obtain a NEW refresh token for the
// Native Calendar Tool (scope: calendar.readonly only).
//
// Usage:
//   1. node scripts/google-calendar-auth.js
//      -> prints the Google authorization URL (does NOT open a browser).
//   2. Open the URL, log in, grant calendar.readonly access.
//      The browser lands on <redirect_uri>?code=XXXX (page may not load;
//      copy the code from the address bar).
//   3. node scripts/google-calendar-auth.js <code>
//      -> exchanges the code for tokens. Prints ONLY whether a refresh
//        token was obtained (masked) and how to put it into .env.
//
// Rules: never prints client_secret / refresh_token / access_token.
// On success the full refresh token is written into .env
// (GOOGLE_CALENDAR_REFRESH_TOKEN=..., replaced in place, other lines
// untouched). Nothing is committed or pushed by this script.
const fs = require('fs');
const path = require('path');

const SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEFAULT_REDIRECT_URI = 'http://localhost:3000/oauth2callback';
const CLIENT_JSON_PATH = path.join(__dirname, '..', 'google-calendar-oauth-client.json');
const ENV_PATH = path.join(__dirname, '..', '.env');

function fail(msg) {
    console.error(`[calendar:auth] ${msg}`);
    process.exit(1);
}

function loadClient() {
    let raw;
    try {
        raw = fs.readFileSync(CLIENT_JSON_PATH, 'utf8');
    } catch {
        fail(`cannot read ${CLIENT_JSON_PATH}`);
    }
    let json;
    try {
        json = JSON.parse(raw);
    } catch {
        fail('client JSON is not valid JSON');
    }
    const section = json.installed || json.web;
    if (!section || typeof section !== 'object') {
        fail('client JSON must contain an "installed" or "web" section');
    }
    const { client_id, client_secret } = section;
    if (!client_id || !client_secret) {
        fail('client JSON section must contain client_id and client_secret');
    }
    const redirectUris = Array.isArray(section.redirect_uris) ? section.redirect_uris : [];
    const redirectUri = redirectUris[0] || DEFAULT_REDIRECT_URI;
    return { client_id, client_secret, redirectUri, usedDefault: redirectUris.length === 0 };
}

async function main() {
    const { client_id, client_secret, redirectUri, usedDefault } = loadClient();
    const code = process.argv[2];

    if (!code) {
        const url = new URL('https://accounts.google.com/o/oauth2/auth');
        url.searchParams.set('client_id', client_id);
        url.searchParams.set('redirect_uri', redirectUri);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('scope', SCOPE);
        url.searchParams.set('access_type', 'offline');
        url.searchParams.set('prompt', 'consent');
        console.log('[calendar:auth] Open this URL in your browser (scope: calendar.readonly only):');
        console.log(url.toString());
        console.log(`[calendar:auth] redirect_uri in use: ${redirectUri}`);
        if (usedDefault) {
            console.log(`[calendar:auth] NOTE: the client JSON has no redirect URI, so the default`);
            console.log(`[calendar:auth] ${DEFAULT_REDIRECT_URI} is used. Google Cloud Console must`);
            console.log(`[calendar:auth] list exactly this URI under Authorized redirect URIs.`);
        }
        console.log('[calendar:auth] After granting access, re-run with the code:');
        console.log('[calendar:auth]   node scripts/google-calendar-auth.js <code>');
        return;
    }

    let res;
    try {
        res = await fetch(TOKEN_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                code,
                client_id,
                client_secret,
                redirect_uri: redirectUri,
                grant_type: 'authorization_code'
            }).toString()
        });
    } catch (e) {
        fail(`token request failed (network): ${e.message}`);
    }
    let data = null;
    try {
        data = await res.json();
    } catch {
        fail('token endpoint returned a non-JSON response');
    }
    if (!res.ok) {
        fail(`token exchange rejected (HTTP ${res.status})`);
    }
    const refreshToken = data && data.refresh_token;
    const obtained = !!refreshToken;
    console.log(`[calendar:auth] refresh_token obtained: ${obtained ? 'yes' : 'no'}`);
    if (!obtained) {
        console.log('[calendar:auth] Google did not return a refresh token. Re-run authorization and make sure prompt=consent was used (the printed URL already includes it).');
        return;
    }
    writeEnvRefreshToken(refreshToken);
    console.log('[calendar:auth] .env updated: yes');
}

function writeEnvRefreshToken(refreshToken) {
    let env = '';
    try {
        env = fs.readFileSync(ENV_PATH, 'utf8');
    } catch {
        fail('.env not found at project root');
    }
    const line = `GOOGLE_CALENDAR_REFRESH_TOKEN=${refreshToken}`;
    const re = /^GOOGLE_CALENDAR_REFRESH_TOKEN=.*$/m;
    if (re.test(env)) {
        env = env.replace(re, () => line);
    } else {
        if (env.length > 0 && !env.endsWith('\n')) env += '\n';
        env += `${line}\n`;
    }
    fs.writeFileSync(ENV_PATH, env);
}

main().catch((e) => fail(e.message || String(e)));
