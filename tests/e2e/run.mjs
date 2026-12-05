#!/usr/bin/env node
/**
 * End-to-end checks: a real browser joins a running Foundry (Nimble + Nim+ + this
 * module) and drives the feature the way a player does. Not part of `npm test`
 * (vitest collects `*.test.mjs` only). See ./README.md for the server.
 *
 *   node tests/e2e/run.mjs                       every tests/e2e/*.e2e.mjs
 *   node tests/e2e/run.mjs sudden-terror         the files whose name contains it
 *
 * Environment:
 *   FVTT_URL         the server (default http://localhost:30200, an isolated scratch server)
 *   FVTT_USER        the user to join as (default: the first Gamemaster)
 *   PLAYWRIGHT_CORE  a playwright-core package (default: the newest under ~/.npm/_npx)
 *   CHROME           a Chromium binary (default: the newest under ~/.cache/ms-playwright)
 *   E2E_HEADED=1     show the browser
 *
 * Each `*.e2e.mjs` default-exports `async (page, ctx) => void` and records its
 * checks with `ctx.check(name, pass, detail)`. Every file gets a fresh page and
 * join; the runner prints each check and exits 1 when any failed or threw.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as lib from './lib.mjs';

const HERE = import.meta.dirname;
const require = createRequire(import.meta.url);

/** The newest match of `leaf` one level under each entry of `root` (by mtime). */
function newest(root, leaf) {
	if (!fs.existsSync(root)) return null;
	const found = fs
		.readdirSync(root)
		.map((entry) => path.join(root, entry, leaf))
		.filter((candidate) => fs.existsSync(candidate))
		.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
	return found[0] ?? null;
}

const playwrightCore = process.env.PLAYWRIGHT_CORE ?? newest(path.join(os.homedir(), '.npm/_npx'), 'node_modules/playwright-core');
const chrome = process.env.CHROME ?? newest(path.join(os.homedir(), '.cache/ms-playwright'), 'chrome-linux64/chrome');
if (!playwrightCore || !chrome) {
	console.error('Set PLAYWRIGHT_CORE (a playwright-core package) and CHROME (a Chromium binary).');
	process.exit(2);
}
const { chromium } = require(playwrightCore);
const URL_BASE = process.env.FVTT_URL ?? 'http://localhost:30200';

const filters = process.argv.slice(2);
const files = fs
	.readdirSync(HERE)
	.filter((file) => file.endsWith('.e2e.mjs'))
	.filter((file) => filters.length === 0 || filters.some((filter) => file.includes(filter)))
	.sort();
if (files.length === 0) {
	console.error(`No e2e file matches ${filters.join(', ')}`);
	process.exit(2);
}

const browser = await chromium.launch({ executablePath: chrome, args: ['--no-proxy-server'], headless: process.env.E2E_HEADED !== '1' });
let failed = 0;
for (const file of files) {
	const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
	const errors = [];
	page.on('pageerror', (error) => errors.push(String(error?.message ?? error)));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	const checks = [];
	const ctx = {
		lib,
		errors,
		check(name, pass, detail) {
			checks.push({ name, pass: !!pass, detail });
		},
	};
	console.log(`\n▶ ${file}`);
	try {
		await lib.join(page, URL_BASE, process.env.FVTT_USER);
		const run = (await import(pathToFileURL(path.join(HERE, file)).href)).default;
		await run(page, ctx);
	} catch (error) {
		checks.push({ name: 'ran to the end', pass: false, detail: String(error?.stack ?? error).slice(0, 1500) });
	}
	// Errors from this module only: the scratch world's own noise is not ours to fail on.
	const ours = errors.filter((text) => /nim-plus|blue-codex|beast|stormshifter/i.test(text));
	if (ours.length) checks.push({ name: 'no console errors from the modules', pass: false, detail: ours.slice(0, 5).join('\n') });
	for (const { name, pass, detail } of checks) {
		console.log(`  ${pass ? '✓' : '✗'} ${name}${detail !== undefined && (!pass || process.env.E2E_VERBOSE) ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
	}
	if (checks.length === 0 || checks.some((each) => !each.pass)) failed += 1;
	await page.close();
}
await browser.close();
console.log(failed ? `\n${failed} of ${files.length} e2e file(s) failed` : `\nall ${files.length} e2e file(s) passed`);
process.exit(failed ? 1 : 0);
