/**
 * A Codex subclass's pool options follow the levels of the class edition in use. The
 * options carry the core classes' levels; Nim+'s edition hands out the same groups at
 * other levels (Sacred Grace: one at 4, 9 and 13 against two at 5; Commander tactics from
 * 2, orders from 4), and at the core levels they were offered as extra picks.
 */
import { describe, expect, it } from 'vitest';
import { createCharacter, findDoc, MODULE_ID, NIM_PLUS_ID, setupWorld } from '../harness/index.mjs';

/** Level a class up to `to`, noting which pool groups each level offers. `picks`: level → names to take. */
async function climb(world, classId, subclass, to, picks = {}) {
	const { env } = await setupWorld(world);
	const { actor } = await createCharacter(env, { classId, abilities: { will: 2, strength: 2 } });
	if (classId === 'commander') {
		// The Level Up window adds this feature at 2; the harness only shows option features.
		const { doc, uuid } = findDoc({ pkg: NIM_PLUS_ID, name: 'Fit for Any Battlefield', class: 'commander' });
		await actor.createEmbeddedDocuments('Item', [{ ...structuredClone(doc), _stats: { compendiumSource: uuid } }]);
	}
	const offered = {};
	for (let level = 2; level <= to; level += 1) {
		offered[level] = {};
		// eslint-disable-next-line no-await-in-loop
		await actor.triggerLevelUp({
			...(level === 3 ? { subclass } : {}),
			pickFeatures: (group, features) => {
				offered[level][group] = features.map((feature) => feature.name);
				return features.filter((feature) => picks[level]?.includes(feature.name));
			},
		});
	}
	return { env, actor, offered };
}

const poolPrompts = (env) => env.dialogs.log.filter((d) => /blue-codex-pool-form/.test(d.content ?? '')).map((d) => d.content.replace(/\s+/g, ' ').match(/Choose <strong>(\d+)<\/strong> (.+?) options?/)?.slice(1).join(' '));

describe('Luminary of Storms: Sacred Grace', () => {
	it("follows Nim+'s Shepherd: the Codex graces at 4, nothing more at 5", async () => {
		const { env, offered } = await climb({ nimPlus: true }, 'shepherd', 'Luminary of Storms', 5, { 4: ['Light Bearer'] });
		expect(offered[4]['sacred-grace']).toEqual(expect.arrayContaining(['Light Bearer', 'Shocking Revival']));
		expect(offered[5]).not.toHaveProperty('sacred-grace');
		expect(poolPrompts(env)).toEqual([]);
		expect(env.Hooks.errors).toEqual([]);
	});

	it("still asks for a grace Nim+'s Shepherd owes", async () => {
		const { env } = await climb({ nimPlus: true }, 'shepherd', 'Luminary of Storms', 4);
		expect(poolPrompts(env)[0]).toMatch(/^1 /);
	});

	it('keeps two at 5 on the core Shepherd', async () => {
		const { env, offered } = await climb({ nimPlus: true, playtest: false }, 'shepherd', 'Luminary of Storms', 5);
		expect(offered[4]).not.toHaveProperty('sacred-grace');
		expect(offered[5]['sacred-grace']).toEqual(expect.arrayContaining(['Light Bearer', 'Shocking Revival']));
		expect(poolPrompts(env)[0]).toMatch(/^2 /);
	});
});

describe('Champion of the Broken: tactics and orders', () => {
	const START = { 2: ['Heavy Strike'], 4: ['Face Me!', 'Hold the Line!'] };

	it("follows Nim+'s Commander: no orders asked for at 3, no second tactic at 4", async () => {
		const { env, offered, actor } = await climb({ nimPlus: true }, 'commander', 'Champion of the Broken', 4, START);
		expect(actor.items.filter((i) => ['Heavy Strike', 'Face Me!', 'Hold the Line!'].includes(i.name))).toHaveLength(3);
		expect(offered[4]).not.toHaveProperty('combat-tactics');
		expect(offered[4]['commanders-orders']).toEqual(expect.arrayContaining(['Face Me!']));
		expect(poolPrompts(env)).toEqual([]);
	});

	it.each([['an order', ['Reposition!']], ['the extra Combat Die', []]])('asks for nothing more when level 6 went to %s', async (_label, picks) => {
		const { env, actor } = await climb({ nimPlus: true }, 'commander', 'Champion of the Broken', 6, { ...START, 6: picks });
		await env.game.modules.get(MODULE_ID).api.choosePoolOptions(actor);
		expect(poolPrompts(env)).toEqual([]);
	});
});
