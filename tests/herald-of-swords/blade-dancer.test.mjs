/**
 * Blade Dancer (Herald of Swords, level 3): "You can use WIL instead of DEX for
 * melee weapons and Armor." scripts/main.mjs reads each worn armor's Armor
 * formula with WIL in DEX's place and adds the difference to the Armor (never
 * less). The armor below are Nimble 0.11's own formulas.
 */
import { describe, expect, it } from 'vitest';
import { setupWorld } from '../harness/index.mjs';

const ARMOR = {
	'Hard Leather': '5',
	'Chain Shirt': '9 + min(@dexterity,2)-@dexterity',
	'Full Plate': '18-@dexterity',
	'Iron Shield': '4',
};

/** A formula against the hero's mods, as Nimble's deterministic bonus reads it. */
function evaluate(formula, data) {
	const js = formula
		.replace(/@(\w+)/g, (_match, key) => String(data[key]))
		.replace(/\bmin\(/g, 'Math.min(')
		.replace(/\bmax\(/g, 'Math.max(');
	return Function(`return (${js});`)();
}

/** Nimble 0.11's character Armor: DEX, then each component (character.ts `_prepareArmorClass`). */
class FakeCharacter {
	constructor({ dex, wil, armor = [], bladeDancer = true }) {
		this.type = 'character';
		const data = { dexterity: dex, will: wil };
		this.items = armor.map(([name, equipped = true]) => ({
			type: 'object',
			name,
			system: { objectType: 'armor', equipped },
			// The system turns off an unequipped armor's rules.
			rules: new Map([['armor', { type: 'armorClass', mode: 'add', formula: ARMOR[name], disabled: !equipped, label: name, test: () => true, resolveFormula: (f) => evaluate(f, data) }]]),
		}));
		if (bladeDancer) this.items.push({ type: 'feature', name: 'Blade Dancer', system: { class: 'songweaver', identifier: '' } });
		this.system = { abilities: { dexterity: { mod: dex }, will: { mod: wil } }, attributes: { armor: { components: [] } } };
	}

	/** The armor rules' `afterPrepareData`, then the Armor. */
	prepare() {
		const components = [];
		for (const item of this.items) {
			for (const rule of item.rules?.values?.() ?? []) {
				if (rule.disabled) continue;
				components.push({ mode: rule.mode, priority: 1, source: rule.label, value: rule.resolveFormula(rule.formula) });
			}
		}
		this.system.attributes.armor.components = components;
		this._prepareArmorClass();
		return this.system.attributes.armor.value;
	}

	_prepareArmorClass() {
		let value = this.system.abilities.dexterity.mod;
		for (const c of this.system.attributes.armor.components) {
			if (c.mode === 'override') value = c.value;
			if (c.mode === 'add') value += c.value;
			if (c.mode === 'multiply') value *= c.value;
		}
		this.system.attributes.armor.value = value;
	}
}

async function bladeDancer() {
	const { env, main } = await setupWorld({ boot: 'init' });
	const h = main.__heraldOfSwords__;
	env.CONFIG.NIMBLE.Actor ??= {};
	env.CONFIG.NIMBLE.Actor.documentClasses = { ...(env.CONFIG.NIMBLE.Actor.documentClasses ?? {}), character: FakeCharacter };
	return h;
}

describe('Blade Dancer: WIL instead of DEX for Armor', () => {
	it('patches the character Armor once', async () => {
		const h = await bladeDancer();
		expect(h.installBladeDancerArmor()).toBe(true);
		expect(h.installBladeDancerArmor()).toBe(false);
	});

	it('WIL takes DEX’s place in every armor: unarmored, leather, mail (capped at 2), plate (none), with a shield', async () => {
		const h = await bladeDancer();
		h.installBladeDancerArmor();
		const armor = (worn) => new FakeCharacter({ dex: 1, wil: 4, armor: worn }).prepare();
		expect(armor([])).toBe(4);
		expect(armor([['Hard Leather']])).toBe(4 + 5);
		expect(armor([['Chain Shirt']])).toBe(9 + 2);
		expect(armor([['Full Plate']])).toBe(18);
		expect(armor([['Hard Leather'], ['Iron Shield']])).toBe(4 + 5 + 4);
		// Carried, not worn: unarmored.
		expect(armor([['Full Plate', false]])).toBe(4);

		const hero = new FakeCharacter({ dex: 1, wil: 4, armor: [['Hard Leather']] });
		hero.prepare();
		expect(hero.system.attributes.armor.components.at(-1)).toEqual({ mode: 'add', priority: 1, source: h.BLADE_DANCER_LABEL, value: 3 });
	});

	it('never lowers the Armor, and does nothing without Blade Dancer', async () => {
		const h = await bladeDancer();
		h.installBladeDancerArmor();
		// WIL below DEX: DEX it is.
		expect(new FakeCharacter({ dex: 3, wil: 1, armor: [['Hard Leather']] }).prepare()).toBe(3 + 5);
		// Mail with DEX 2, WIL 5: the cap keeps both at 2, nothing to add.
		const mail = new FakeCharacter({ dex: 2, wil: 5, armor: [['Chain Shirt']] });
		expect(mail.prepare()).toBe(9 + 2);
		expect(mail.system.attributes.armor.components.map((c) => c.source)).not.toContain(h.BLADE_DANCER_LABEL);
		expect(new FakeCharacter({ dex: 1, wil: 4, armor: [['Hard Leather']], bladeDancer: false }).prepare()).toBe(1 + 5);
		expect(h.ownsBladeDancer({ items: [{ type: 'feature', name: 'Blade Dancer', system: { class: 'songweaver' } }] })).toBe(true);
		expect(h.ownsBladeDancer({ items: [{ type: 'feature', name: 'Blade Dancer', system: { class: 'cheat' } }] })).toBe(false);
	});
});
