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

	await lib.cleanup(page);
}
