/**
 * Herald of Swords, Blade Dancer (level 3): "You can use WIL instead of DEX for
 * melee weapons and Armor" (report: WIL does not add to Armor). DEX 1, WIL 4.
 */
const CODEX = 'blue-codex-package.blue-codex-class-features';

export default async function bladeDancer(page, { lib, check }) {
	check('Blue’s Codex is active', await lib.requireModules(page, ['blue-codex-package']));
	await lib.cleanup(page);
	const system = { abilities: { dexterity: { baseValue: 1 }, will: { baseValue: 4 } }, attributes: { hp: { value: 20, max: 20 } } };
	const chainShirt = { pack: 'nimble.nimble-items', name: 'Chain Shirt', update: { system: { equipped: true } } };
	const id = await lib.makeCharacter(page, { name: 'Blade Dancer', system, items: [{ pack: CODEX, name: 'Blade Dancer' }, chainShirt] });
	const plain = await lib.makeCharacter(page, { name: 'No Blade Dancer', system, items: [chainShirt] });
	const armor = (actorId) => lib.withActor(page, actorId, (actor) => ({ value: actor.system.attributes.armor.value, hint: actor.system.attributes.armor.hint }));

	const mail = await armor(id);
	check('Chain Shirt: 9 + WIL (capped at 2, as DEX would be)', mail.value === 11, mail);
	check('the Armor breakdown names Blade Dancer', /Blade Dancer/.test(mail.hint ?? ''), mail.hint);
	check('without Blade Dancer it is still DEX (9 + 1)', (await armor(plain)).value === 10, await armor(plain));

	const sheet = await lib.openSheet(page, id);
	const shown = await page.$eval(sheet, (el) => /Armor\s*(\d+)/i.exec(el.textContent.replace(/\s+/g, ' '))?.[1] ?? null);
	check('the sheet shows Armor 11', shown === '11', shown);

	// The sheet's EQUIPPED toggle (it switches the armor's rules off with it).
	await lib.withActor(page, id, (actor) => actor.items.getName('Chain Shirt').toggleEquipment());
	const unarmored = await lib.until(page, id, (actor) => actor.system.attributes.armor.value === 4 && actor.system.attributes.armor.value, null, { timeout: 5000 });
	check('unarmored: Armor = WIL', unarmored === 4, await armor(id));
	await page.evaluate(() => Object.values(ui.windows ?? {}).forEach((app) => app.close?.()));
	await lib.cleanup(page);

	/* ── Melee weapons: WIL instead of DEX ── */
	const equipped = (name) => ({ pack: 'nimble.nimble-items', name, update: { system: { equipped: true } } });
	const arms = [equipped('Dagger'), equipped('Shortbow'), equipped('Longsword')];
	const strong = { ...system, abilities: { ...system.abilities, strength: { baseValue: 2 } } };
	const dancer = await lib.makeCharacter(page, { name: 'Blade Dancer', system: strong, items: [{ pack: CODEX, name: 'Blade Dancer' }, ...arms] });
	const other = await lib.makeCharacter(page, { name: 'No Blade Dancer', system: strong, items: arms });
	const firstDamage = (actorId) =>
		lib.withActor(page, actorId, (actor) =>
			Object.fromEntries(['Dagger', 'Shortbow', 'Longsword'].map((name) => [name, actor.items.getName(name).system.activation.effects.find((node) => node.type === 'damage')?.formula])),
		);
	const mine = await firstDamage(dancer);
	check('Dagger (melee, DEX): the higher of DEX and WIL', /max\(@dexterity, @will\)/.test(mine.Dagger), mine);
	check('Shortbow (ranged) keeps DEX, Longsword keeps STR', !/@will/.test(mine.Shortbow) && !/@will/.test(mine.Longsword), mine);
	check('without Blade Dancer the Dagger keeps DEX', !/@will/.test((await firstDamage(other)).Dagger), await firstDamage(other));

	const weaponsSheet = await lib.openSheet(page, dancer);
	await page.click(`${weaponsSheet} button:has-text("Actions")`);
	await page.waitForTimeout(500);
	const line = (name) =>
		page.$eval(weaponsSheet, (el, wanted) => {
			const row = [...el.querySelectorAll('.row')].find((each) => each.querySelector(`button[aria-label="Use ${wanted}"]`));
			return row?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
		}, name);
	const daggerLine = await line('Dagger');
	// The sheet writes the formula with the numbers in: the higher of DEX 1 and WIL 4.
	check('the sheet shows the Dagger with WIL in the choice (1d4 + max(1, 4))', /1d4\s*\+\s*max\(1,\s*4\)/.test(daggerLine ?? ''), daggerLine);
	const bowLine = await line('Shortbow');
	check('the sheet shows the Shortbow with DEX (1d6+1)', /1d6\s*\+\s*1\b/.test(bowLine ?? ''), bowLine);

	// A real roll: what it adds to the dice is WIL.
	const rolled = await lib.withActor(page, dancer, async (actor) => {
		const before = game.messages.size;
		await actor.items.getName('Dagger').activate({ fastForward: true });
		for (let i = 0; i < 50 && game.messages.size === before; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		const roll = game.messages.contents.at(-1)?.rolls?.find((each) => each.dice?.length);
		if (!roll) return null;
		const dice = roll.dice.flatMap((die) => die.results.filter((result) => result.active !== false).map((result) => result.result)).reduce((a, b) => a + b, 0);
		return { formula: roll.formula, total: roll.total, dice, added: roll.total - dice };
	});
	check('rolling the Dagger adds WIL (4) to the dice', rolled?.added === 4 || /max\(1, 4\)/.test(rolled?.formula ?? ''), rolled);

	await page.evaluate(() => Object.values(ui.windows ?? {}).forEach((app) => app.close?.()));
	await lib.cleanup(page);
}
