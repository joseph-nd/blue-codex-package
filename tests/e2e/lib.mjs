/**
 * Helpers for the e2e files (see ./run.mjs). Node-side functions taking the
 * Playwright `page`; the work happens in the page through `page.evaluate`.
 * Every actor they make is named "E2E …" and `cleanup` deletes them.
 */

export const PREFIX = 'E2E ';

/** Join the world as `user` (default: the first Gamemaster) and wait for it to be ready. */
export async function join(page, base, user) {
	await page.goto(`${base}/join`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('select[name=userId]', { timeout: 60000 });
	const options = await page.$$eval('select[name=userId] option', (all) => all.map((option) => [option.value, option.textContent.trim()]));
	const pick = options.find(([value, text]) => value && (user ? text === user : /gamemaster/i.test(text))) ?? options.find(([value]) => value);
	if (!pick) throw new Error('No user to join as');
	await page.selectOption('select[name=userId]', pick[0]);
	await page.click('button[name=join]');
	await ready(page);
}

/** Wait for `game.ready`, then for the startup tasks (migrations, one-time fixes) to settle. */
export async function ready(page) {
	await page.waitForFunction(() => window.game?.ready === true, null, { timeout: 300000 });
	await page.waitForTimeout(3000);
	await closeDialogs(page);
}

/** Reload the page (same session) and wait for the world again. */
export async function reload(page) {
	await page.reload({ waitUntil: 'domcontentloaded' });
	await ready(page);
}

/**
 * Make sure `ids` are active modules (turning them on reloads the page) and
 * that the module's class automation is on.
 */
export async function requireModules(page, ids) {
	const missing = await page.evaluate((wanted) => wanted.filter((id) => !game.modules.get(id)?.active), ids);
	if (missing.length) {
		await page.evaluate(async (wanted) => {
			const config = foundry.utils.deepClone(game.settings.get('core', 'moduleConfiguration') ?? {});
			for (const id of wanted) config[id] = true;
			await game.settings.set('core', 'moduleConfiguration', config);
		}, missing);
		await reload(page);
	}
	return page.evaluate((wanted) => wanted.every((id) => game.modules.get(id)?.active), ids);
}

/** Close any open dialog window (startup prompts, a Codex schools prompt) by its first button. */
export async function closeDialogs(page) {
	await page.evaluate(async () => {
		for (const app of [...(foundry.applications.instances?.values?.() ?? [])]) {
			const isDialog = app instanceof foundry.applications.api.DialogV2;
			if (isDialog && app.rendered) await app.close().catch(() => {});
		}
	});
}

/** Delete every actor named "E2E …". */
export async function cleanup(page) {
	await page.evaluate(async (prefix) => {
		const ids = game.actors.filter((actor) => actor.name.startsWith(prefix)).map((actor) => actor.id);
		if (ids.length) await Actor.implementation.deleteDocuments(ids);
	}, PREFIX);
}

/**
 * Create a character named `PREFIX + name` with copies of compendium items:
 * `items` is a list of `{ pack, name, update? }` (or `{ data }` for raw item data).
 * Returns the actor id. `system` is merged into the actor's data.
 */
export async function makeCharacter(page, { name, items = [], system = {}, flags = {} }) {
	return page.evaluate(
		async ({ name, items, system, flags }) => {
			const data = [];
			for (const spec of items) {
				if (spec.data) {
					data.push(spec.data);
					continue;
				}
				const pack = game.packs.get(spec.pack);
				if (!pack) throw new Error(`No pack ${spec.pack}`);
				const index = await pack.getIndex();
				const entry = index.find((each) => each.name === spec.name);
				if (!entry) throw new Error(`No "${spec.name}" in ${spec.pack}`);
				const doc = await pack.getDocument(entry._id);
				const item = doc.toObject();
				item._stats = { ...(item._stats ?? {}), compendiumSource: doc.uuid };
				if (spec.update) foundry.utils.mergeObject(item, spec.update);
				data.push(item);
			}
			const actor = await Actor.implementation.create({ name, type: 'character', system, flags, items: data }, { renderSheet: false });
			return actor.id;
		},
		{ name: `${PREFIX}${name}`, items, system, flags },
	);
}

/** Run `fn(actor, args)` in the page against the actor with `actorId`; returns its result. */
export async function withActor(page, actorId, fn, args = null) {
	return page.evaluate(
		async ({ actorId, source, args }) => {
			const actor = game.actors.get(actorId);
			// eslint-disable-next-line no-new-func
			const run = new Function(`return (${source});`)();
			return run(actor, args);
		},
		{ actorId, source: fn.toString(), args },
	);
}

/** Open the actor's sheet and return a CSS selector for its window. */
export async function openSheet(page, actorId) {
	const id = await page.evaluate(async (actorId) => {
		const actor = game.actors.get(actorId);
		await actor.sheet.render({ force: true });
		for (let i = 0; i < 50 && !actor.sheet.rendered; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		return actor.sheet.id;
	}, actorId);
	const selector = `#${id}`;
	await page.waitForSelector(selector, { timeout: 15000 });
	await page.waitForTimeout(800);
	return selector;
}

/** Wait until `fn(actor, args)` in the page returns a truthy value (or time out); returns that value. */
export async function until(page, actorId, fn, args = null, { timeout = 10000, step = 200 } = {}) {
	const start = Date.now();
	let value;
	while (Date.now() - start < timeout) {
		value = await withActor(page, actorId, fn, args);
		if (value) return value;
		await page.waitForTimeout(step);
	}
	return value;
}
