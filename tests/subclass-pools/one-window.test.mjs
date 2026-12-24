/**
 * The "choose your pool options" window of a hero opens once, however often the sheet renders
 * while the pool data still loads, and never grants an option the hero already has. A level-up
 * renders the sheet many times; on a slow server each render opened a window of its own and
 * each confirm added one more copy of the same tactic.
 */
import { describe, expect, it } from 'vitest';
import { createCharacter, setupWorld } from '../harness/index.mjs';

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const render = (env, actor) => env.Hooks.callAll('renderPlayerCharacterSheet', { document: actor, actor, element: null });
const poolWindows = (env) => env.dialogs.log.filter((d) => /blue-codex-pool-form/.test(d.content ?? ''));
const count = (actor, name) => actor.items.filter((i) => i.name === name).length;

/** A level 3 Champion of the Bringer who still owes a tactic, in a world whose index requests take `delay` ms. */
async function commander(delay = 20) {
	const { env } = await setupWorld({ nimPlus: true });
	const { actor } = await createCharacter(env, { classId: 'commander' });
	await actor.triggerLevelUp();
	const proto = env.CompendiumCollection.prototype;
	const quick = proto.getIndex;
	proto.getIndex = async function slowGetIndex(...args) {
		await wait(delay);
		return quick.apply(this, args);
	};
	return { env, actor };
}

/** Answer the pool windows like a player who takes the first options on offer; notes how many stand open at once. */
const answer = (env, { times = 12, before } = {}) => {
	const seen = { open: 0, most: 0 };
	for (let i = 0; i < times; i += 1) {
		env.dialogs.answerWhen(/blue-codex-pool-form/, async (config) => {
			seen.open += 1;
			seen.most = Math.max(seen.most, seen.open);
			await wait(15);
			await before?.();
			seen.open -= 1;
			const need = Number(/<strong>(\d+)<\/strong>/.exec(config.content)[1]);
			return [...config.content.matchAll(/value="([^"]+)"/g)].slice(0, need).map((m) => m[1]);
		});
	}
	return seen;
};

const becomeBringer = (actor) => actor.createEmbeddedDocuments('Item', [
	{ name: 'Champion of the Bringer', type: 'subclass', system: { identifier: 'champion-of-the-bringer', parentClass: 'commander' } },
]);

describe('subclass pool window', () => {
	it('opens once while the sheet renders again and again', async () => {
		const { env, actor } = await commander();
		const seen = answer(env);
		await becomeBringer(actor);
		for (let i = 0; i < 6; i += 1) {
			render(env, actor);
			// eslint-disable-next-line no-await-in-loop
			await wait(3);
		}
		await wait(400);
		expect(seen.most).toBe(1);
		expect(poolWindows(env)).toHaveLength(1);
		const names = actor.items.filter((i) => i.flags?.['blue-codex-package']?.pool).map((i) => i.name);
		expect(names).toEqual(['Blazing Strike']);
	});

	it('grants nothing when the pick was made elsewhere while the window stood open', async () => {
		const { env, actor } = await commander(0);
		const option = { name: 'Sundering Strike', type: 'feature', system: { identifier: 'sundering-strike', group: 'combat-tactics', class: 'commander' }, flags: { 'blue-codex-package': { pool: { subclass: 'champion-of-the-bringer', group: 'combat-tactics' } } } };
		answer(env, { times: 1, before: () => actor.createEmbeddedDocuments('Item', [option]) });
		await becomeBringer(actor);
		await wait(300);
		expect(poolWindows(env)).toHaveLength(1);
		expect(count(actor, 'Sundering Strike')).toBe(1);
	});

	it('asks again at the next level after the window was closed', async () => {
		const { env, actor } = await commander(0);
		await becomeBringer(actor);
		await wait(150);
		render(env, actor);
		await wait(150);
		expect(poolWindows(env)).toHaveLength(1);
		await actor.items.find((i) => i.type === 'class').update({ 'system.classLevel': 3 });
		await wait(150);
		expect(poolWindows(env)).toHaveLength(2);
	});
});
