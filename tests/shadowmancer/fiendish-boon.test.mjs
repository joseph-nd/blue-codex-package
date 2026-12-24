/**
 * Fiendish Boon (system Greater Invocation): "Increase your DEX or INT by 1. You have 1 fewer
 * maximum Hit Dice." Nimble 0.12 ships its two rules (INT fixed) and its world migration adds them
 * to every owned copy, also to one this module automated on 0.11: one pair must be left, with the
 * ability the player chose. A new pick still asks for DEX or INT.
 */
import { describe, expect, it } from 'vitest';
import { adoptActor, MODULE_ID, setupWorld } from '../harness/index.mjs';

const SOURCE = 'Compendium.nimble.nimble-class-features.Item.YkmdeKqEaGwhcKz1';
const SYSTEM_PAIR = [
	{ type: 'abilityBonus', id: 'fiendishBoonStat', label: 'Fiendish Boon (INT, or edit this rule for DEX)', value: '1', abilities: ['intelligence'] },
	{ type: 'maxHitDice', id: 'fiendishBoonHitDice', label: 'Fiendish Boon', value: '-1', dieSize: 0 },
];
/** What this module wrote on 0.11. */
const ourPair = (ability, n = 1) => [
	{ id: `ourHitDiceRule0${n}`, type: 'maxHitDice', value: '-1', dieSize: 0, label: 'Fiendish Boon' },
	{ id: `ourAbilityRule0${n}`, type: 'abilityBonus', value: '1', abilities: [ability], label: 'Fiendish Boon' },
];
const boon = (_id, rules, ability) => ({
	_id,
	name: 'Fiendish Boon',
	type: 'feature',
	system: { class: 'shadowmancer', group: 'greater-invocations', rules },
	flags: ability ? { [MODULE_ID]: { fiendishBoon: { ability } } } : {},
	_stats: { compendiumSource: SOURCE },
});

async function world(items) {
	const { env } = await setupWorld({ isGM: true });
	const actor = adoptActor(env, { _id: 'boonHero00000001', name: 'Umbra', type: 'character', system: {}, items });
	return { env, actor, sync: () => globalThis.game.modules.get(MODULE_ID).api.syncSubclassFeatures(actor) };
}

const bonuses = (item) => item.system.rules.filter((r) => r.type === 'abilityBonus').flatMap((r) => r.abilities);
const hitDice = (item) => item.system.rules.filter((r) => r.type === 'maxHitDice').length;
const prompts = (env) => env.dialogs.log.filter((d) => /Fiendish Boon/.test(d.title ?? d.config?.window?.title ?? '')).length;

describe('Fiendish Boon', () => {
	it('a 0.11 copy the migration automated again keeps one pair, with the chosen ability', async () => {
		const { env, actor, sync } = await world([
			boon('boonItem00000001', [...ourPair('dexterity'), ...SYSTEM_PAIR], 'dexterity'),
			boon('boonItem00000002', [...ourPair('intelligence', 2), ...SYSTEM_PAIR], 'intelligence'),
		]);
		await sync();
		const [dex, int] = [actor.items.get('boonItem00000001'), actor.items.get('boonItem00000002')];
		expect(bonuses(dex)).toEqual(['dexterity']);
		expect(bonuses(int)).toEqual(['intelligence']);
		expect([dex, int].map(hitDice)).toEqual([1, 1]);
		expect(dex.system.rules.map((r) => r.id)).toEqual(['fiendishBoonStat', 'fiendishBoonHitDice']);
		expect(prompts(env)).toBe(0);
	});

	it('a rule the GM edits afterwards is left alone', async () => {
		const edited = [{ ...SYSTEM_PAIR[0], abilities: ['will'] }, SYSTEM_PAIR[1]];
		const { actor, sync } = await world([boon('boonItem00000001', edited, 'dexterity')]);
		await sync();
		expect(bonuses(actor.items.get('boonItem00000001'))).toEqual(['will']);
	});

	it('a 0.11 copy on 0.11 (no system rules) keeps our pair', async () => {
		const { actor, sync } = await world([boon('boonItem00000001', ourPair('dexterity'), 'dexterity')]);
		await sync();
		expect(actor.items.get('boonItem00000001').system.rules).toEqual(ourPair('dexterity'));
	});

	it('an untouched system copy is not asked about when the sheet opens', async () => {
		const { env, actor, sync } = await world([boon('boonItem00000001', SYSTEM_PAIR)]);
		await sync();
		expect(prompts(env)).toBe(0);
		expect(bonuses(actor.items.get('boonItem00000001'))).toEqual(['intelligence']);
	});

	it('a new pick asks for the ability and writes it into the system rule', async () => {
		const { env, actor } = await world([]);
		env.dialogs.answer({ action: 'confirm', checked: ['dexterity'] });
		const { _id, ...data } = boon('x', SYSTEM_PAIR);
		const [item] = await actor.createEmbeddedDocuments('Item', [data]);
		for (let i = 0; i < 20 && bonuses(item)[0] !== 'dexterity'; i += 1) await new Promise((r) => setTimeout(r, 5));
		expect(prompts(env)).toBe(1);
		expect(bonuses(item)).toEqual(['dexterity']);
		expect(hitDice(item)).toBe(1);
		expect(item.flags[MODULE_ID].fiendishBoon).toEqual({ ability: 'dexterity' });
	});
});
