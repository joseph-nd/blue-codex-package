/**
 * Summons used by a PLAYER while a GM is online. By Foundry's default rights a player
 * may neither create nor delete a token, so the cast, Swarming Shadows, the Greater
 * Shadow features and every dismissal go to the acting GM's page through the relay.
 * It may only do what that hero's own feature does, for a user who owns the hero.
 */
import { describe, expect, it } from 'vitest';
import { randomID } from '../harness/index.mjs';
import { giveFeature, MODULE_ID, placeEnemy, placeShadow, poolOf, shadowmancerWorld, startCombat, summonsOf } from './helpers.mjs';

const stranger = { id: 'stranger00000001', name: 'Stranger', isGM: false };

/**
 * A started fight seen from the player's page, with the other pages behind it:
 * `gm` 'on' (the acting GM answers), 'off' (no GM online), 'silent' (online, no answer).
 * Tokens can only be made or deleted while a GM's page runs.
 */
async function playerWorld({ gm = 'on', secondGM = false, ...options } = {}) {
	const w = await shadowmancerWorld({ level: 10, ...options });
	const { env, scene, actor } = w;
	const { gm: gmUser, player } = env.users;
	await actor.update({ ownership: { default: 0, [player.id]: 3 } });
	startCombat(env);
	Object.assign(w, { made: [], refused: 0, relays: [], gmPageFails: false });
	const as = (user) => {
		env.game.user = user;
	};
	const { createEmbeddedDocuments, deleteEmbeddedDocuments } = scene;
	const guard = (original, note) =>
		async function guarded(type, list, opts) {
			if (!env.game.user.isGM) {
				w.refused += 1;
				throw new Error('User Player lacks permission to change Token');
			}
			if (w.gmPageFails) throw new Error('the GM page broke');
			note?.(list);
			return original.call(scene, type, list, opts);
		};
	scene.createEmbeddedDocuments = guard(createEmbeddedDocuments, (list) => w.made.push(...list));
	scene.deleteEmbeddedDocuments = guard(deleteEmbeddedDocuments);

	const activeGM = { ...gmUser, isGM: true, get isSelf() { return env.game.user === gmUser; } };
	env.game.users.activeGM = gm === 'off' ? null : activeGM;
	const post = env.ChatMessage.create;
	env.ChatMessage.create = async (data) => {
		const message = { ...(await post(data)), author: env.game.user };
		const relay = data.flags?.[MODULE_ID]?.gmRelay;
		if (!relay) return message;
		w.relays.push(relay.op);
		if (gm !== 'on') return message;
		const pages = secondGM ? [{ id: randomID(), name: 'Second GM', isGM: true }, gmUser] : [gmUser];
		message.delete = async (opts = {}) => {
			as(player);
			env.Hooks.callAll('deleteChatMessage', message, opts, gmUser.id);
		};
		for (const page of pages) {
			as(page);
			env.Hooks.callAll('createChatMessage', message, {}, player.id);
		}
		return message;
	};
	as(player);
	w.op = (name, payload, user = player) => {
		as(gmUser);
		return Promise.resolve(w.h.GM_RELAY_OPS.get(name)(payload, { user })).finally(() => as(player));
	};
	w.warnings = () => env.notifications.all.map((n) => n.message ?? n.text ?? String(n));
	w.asGM = () => as(gmUser);
	return w;
}

const owners = (w) => w.made.map((data) => data.delta?.ownership ?? null);

describe('a player casts Summon Shadow', () => {
	it('the acting GM places the Shadows, the player owns them, nothing is refused', async () => {
		const w = await playerWorld();
		await w.h.summonFromCast(w.summonShadow, {});
		expect(summonsOf(w.scene, w.actor)).toHaveLength(3); // 1 + LVL 10 / 5
		expect(owners(w)).toEqual(Array(3).fill({ [w.env.users.player.id]: 3 }));
		expect({ relays: w.relays, refused: w.refused, warnings: w.warnings() }).toEqual({ relays: ['summonFromCast'], refused: 0, warnings: [] });
	});

	it('once, with two GMs online', async () => {
		const w = await playerWorld({ secondGM: true });
		await w.h.summonFromCast(w.summonShadow, {});
		expect(w.made).toHaveLength(3);
	});

	it('a GM casting for the hero places them directly and gives nobody the tokens', async () => {
		const w = await playerWorld();
		w.asGM();
		await w.h.summonFromCast(w.summonShadow, {});
		expect(w.relays).toEqual([]);
		expect(owners(w)).toEqual([null, null, null]);
	});

	it('no GM online: stopped before anything is paid', async () => {
		const w = await playerWorld({ gm: 'off' });
		await expect(w.h.summonActivationBlocked(w.summonShadow)).resolves.toBe(true);
		expect(w.warnings()).toEqual([expect.stringMatching(/needs a GM online.*Nothing was spent/)]);
		expect({ relays: w.relays, refused: w.refused }).toEqual({ relays: [], refused: 0 });
	});

	it('the GM page fails: the player is told, once', async () => {
		const w = await playerWorld();
		w.gmPageFails = true;
		await w.h.summonFromCast(w.summonShadow, {});
		expect(summonsOf(w.scene, w.actor)).toHaveLength(0);
		expect(w.warnings()).toEqual([expect.stringMatching(/was not placed/)]);
	});

	it('the GM page does not answer: the wait ends', async () => {
		const w = await playerWorld({ gm: 'silent' });
		await expect(w.h.askGM('summonFromCast', {}, { timeoutMs: 10 })).resolves.toBe(false);
	});

	it('only an owner of the hero may ask, not an owner of its Shadow', async () => {
		const w = await playerWorld();
		placeShadow(w.env, w.scene, w.actor, [1, 1]); // the stand-in Shadow is everybody's
		const payload = { itemUuid: w.summonShadow.uuid, sceneId: w.scene.id };
		await expect(w.op('summonFromCast', payload, stranger)).resolves.toBe(false);
		expect(w.made).toHaveLength(0);
	});

	it('only an item that summons, onto a scene that exists', async () => {
		const w = await playerWorld();
		await expect(w.op('summonFromCast', { itemUuid: w.shadowBlast.uuid, sceneId: w.scene.id })).resolves.toBe(false);
		await expect(w.op('summonFromCast', { itemUuid: w.summonShadow.uuid, sceneId: 'nowhere' })).resolves.toBe(false);
		expect(w.made).toHaveLength(0);
	});

	it('the answer is "done" only when something new stands there', async () => {
		const w = await playerWorld();
		for (let i = 0; i < 3; i += 1) placeShadow(w.env, w.scene, w.actor, [i, 1]); // the limit: INT 3
		await expect(w.op('summonFromCast', { itemUuid: w.summonShadow.uuid, sceneId: w.scene.id })).resolves.toBe(false);
	});

	it('the Greater Shadow chosen on the player\'s page travels along and is spent once', async () => {
		const w = await playerWorld({ level: 20, abilities: { intelligence: 5 } });
		const usurper = await giveFeature(w.actor, 'Eldritch Usurper', { pool: 'eldritch-usurper' });
		w.env.dialogs.answerWhen(/Eldritch Usurper/, 'greater');
		await expect(w.h.summonActivationBlocked(w.summonShadow)).resolves.toBe(false);
		await w.h.summonFromCast(w.summonShadow, {});
		expect(w.h.pendingGreaterShadows.size).toBe(0);
		expect(summonsOf(w.scene, w.actor, 'greater-shadow')).toHaveLength(1);
		expect(summonsOf(w.scene, w.actor)).toHaveLength(0);
		expect(poolOf(usurper, 'eldritch-usurper')).toBe(0);
		// Asked for again with no use left: refused.
		await expect(w.op('summonFromCast', { itemUuid: w.summonShadow.uuid, sceneId: w.scene.id, greater: true })).resolves.toBe(false);
		expect(w.made).toHaveLength(1);
	});
});

describe('a player\'s summon is dismissed', () => {
	it('by the acting GM\'s page', async () => {
		const w = await playerWorld();
		const shadow = placeShadow(w.env, w.scene, w.actor, [1, 1]);
		await expect(w.h.dismissSummon(shadow, { summonerActor: w.actor })).resolves.toBe(true);
		expect(summonsOf(w.scene, w.actor)).toHaveLength(0);
		expect({ relays: w.relays, refused: w.refused }).toEqual({ relays: ['dismissSummon'], refused: 0 });
	});

	it('not for a stranger, and never a token that is no summon', async () => {
		const w = await playerWorld();
		const shadow = placeShadow(w.env, w.scene, w.actor, [1, 1]);
		const foe = placeEnemy(w.env, w.scene, 'Goblin', [3, 1]);
		await expect(w.op('dismissSummon', { tokenUuid: shadow.uuid }, stranger)).resolves.toBe(false);
		await expect(w.op('dismissSummon', { tokenUuid: foe.uuid })).resolves.toBe(false);
		expect(w.scene.tokens.has(shadow.id) && w.scene.tokens.has(foe.id)).toBe(true);
	});

	it('or the player is told that it is still there', async () => {
		const w = await playerWorld();
		const shadow = placeShadow(w.env, w.scene, w.actor, [1, 1]);
		w.gmPageFails = true;
		await expect(w.h.dismissSummon(shadow, { summonerActor: w.actor })).resolves.toBe(false);
		expect(w.warnings()).toEqual([expect.stringMatching(/still on the scene/)]);
	});

	it('with its last heal (Lifebinding Spirit)', async () => {
		const w = await playerWorld();
		const spirit = placeShadow(w.env, w.scene, w.actor, [1, 1], { flags: { charges: 1 } });
		const heal = { actor: spirit.actor, name: 'Mend', flags: { [MODULE_ID]: { automation: { consumesSummonCharge: true } } } };
		await w.h.consumeSummonCharge(heal, {});
		expect(w.scene.tokens.has(spirit.id)).toBe(false);
	});
});

describe('Swarming Shadows on a player\'s page', () => {
	const maxRoll = { terms: [{ faces: 12, results: [{ result: 12, active: true }] }] };

	it('one more Shadow through the acting GM', async () => {
		const w = await playerWorld();
		await giveFeature(w.actor, 'Swarming Shadows');
		const shadow = placeShadow(w.env, w.scene, w.actor, [1, 1]);
		const foe = placeEnemy(w.env, w.scene, 'Goblin', [3, 1]);
		await w.h.maybeSwarmFromMinionAttack(shadow, [maxRoll], foe, w.scene);
		expect(summonsOf(w.scene, w.actor)).toHaveLength(2);
		expect(owners(w)).toEqual([{ [w.env.users.player.id]: 3 }]);
	});

	it('not without the feature, and not past the limit whatever the message says', async () => {
		const w = await playerWorld();
		const ask = () => w.op('spawnSwarmingShadow', { casterUuid: w.actor.uuid, sceneId: w.scene.id, ignoreCap: true });
		await expect(ask()).resolves.toBe(false);
		await giveFeature(w.actor, 'Swarming Shadows');
		for (let i = 0; i < 3; i += 1) placeShadow(w.env, w.scene, w.actor, [i, 1]); // INT 3
		await expect(ask()).resolves.toBe(false);
		expect(w.made).toHaveLength(0);
	});

	it('a GM\'s attack with a Shadow the player asked for: the new one is the player\'s too', async () => {
		const w = await playerWorld();
		await giveFeature(w.actor, 'Swarming Shadows');
		const theirs = placeShadow(w.env, w.scene, w.actor, [1, 1], { flags: { playerOwned: true } });
		const placed = placeShadow(w.env, w.scene, w.actor, [2, 1]);
		const foe = placeEnemy(w.env, w.scene, 'Goblin', [4, 1]);
		w.asGM();
		for (const shadow of [theirs, placed]) {
			await w.h.maybeSwarmFromMinionAttack(shadow, [maxRoll], foe, w.scene);
			await w.scene.deleteEmbeddedDocuments('Token', summonsOf(w.scene, w.actor).filter((t) => t !== theirs && t !== placed).map((t) => t.id));
		}
		expect(owners(w)).toEqual([{ [w.env.users.player.id]: 3 }, null]);
	});
});

describe('a Greater Shadow on a player\'s page', () => {
	async function consumingDark(options) {
		const w = await playerWorld({ level: 15, ...options });
		w.shadow = placeShadow(w.env, w.scene, w.actor, [1, 1]);
		w.feature = await giveFeature(w.actor, 'The Consuming Dark');
		globalThis.canvas.tokens.controlled = [{ document: w.shadow }];
		w.use = async () => {
			if (await w.h.shadowmancerFeatureActivationBlocked(w.feature)) return 'blocked';
			await w.h.handleShadowmancerFeatureUsed(w.feature);
			return 'used';
		};
		w.count = () => [summonsOf(w.scene, w.actor).length, summonsOf(w.scene, w.actor, 'greater-shadow').length];
		return w;
	}

	it('The Consuming Dark: one Greater Shadow in place of the Shadow', async () => {
		const w = await consumingDark();
		await expect(w.use()).resolves.toBe('used');
		expect(w.count()).toEqual([0, 1]);
		expect(owners(w)).toEqual([{ [w.env.users.player.id]: 3 }]);
		expect({ relays: w.relays, refused: w.refused, warnings: w.warnings() }).toEqual({ relays: ['greaterShadowFeature'], refused: 0, warnings: [] });
	});

	it('when the Greater Shadow cannot come, the Shadow stays and the player is told', async () => {
		const w = await consumingDark();
		w.gmPageFails = true;
		await w.use();
		expect(w.count()).toEqual([1, 0]);
		expect(w.warnings()).toEqual([expect.stringMatching(/not placed and your Shadow stays/)]);
	});

	it('no GM online: stopped before the use is spent', async () => {
		const w = await consumingDark({ gm: 'off' });
		await expect(w.use()).resolves.toBe('blocked');
		expect(w.count()).toEqual([1, 0]);
		expect(w.warnings()).toEqual([expect.stringMatching(/needs a GM online.*Nothing was spent/)]);
	});

	it('only one of this hero\'s own Shadows can make way for it', async () => {
		const w = await consumingDark();
		const foe = placeEnemy(w.env, w.scene, 'Goblin', [3, 1]);
		const other = placeShadow(w.env, w.scene, { uuid: 'Actor.somebodyElse0001' }, [4, 1]);
		for (const token of [foe, other]) {
			await expect(w.op('greaterShadowFeature', { itemUuid: w.feature.uuid, sceneId: w.scene.id, shadowId: token.id })).resolves.toBe(false);
			expect(w.scene.tokens.has(token.id)).toBe(true);
		}
		await expect(w.op('greaterShadowFeature', { itemUuid: w.summonShadow.uuid, sceneId: w.scene.id, shadowId: w.shadow.id })).resolves.toBe(false);
		await expect(w.op('greaterShadowFeature', { itemUuid: w.feature.uuid, sceneId: w.scene.id, shadowId: w.shadow.id }, stranger)).resolves.toBe(false);
		expect(w.made).toHaveLength(0);
	});

	it('Eldritch Usurper\'s own use', async () => {
		const w = await playerWorld({ level: 20 });
		const feature = await giveFeature(w.actor, 'Eldritch Usurper', { pool: 'eldritch-usurper' });
		await expect(w.h.shadowmancerFeatureActivationBlocked(feature)).resolves.toBe(false);
		await w.h.handleShadowmancerFeatureUsed(feature);
		expect(summonsOf(w.scene, w.actor, 'greater-shadow')).toHaveLength(1);
	});
});

describe('the GM\'s page looks at something else, or comes late', () => {
	const SEEN = 'combatArena00001'; // the fight on the player's page (startCombat)
	/** What `game.combat` is on each page: Foundry gives the fight that page's tracker shows. */
	const shows = (w, { player, gm }) => {
		Object.defineProperty(w.env.game, 'combat', { configurable: true, get: () => (w.env.game.user.isGM ? gm : player) });
	};
	const fights = (tokens) => tokens.map((token) => token.flags[MODULE_ID].summon.combatId);

	it('Summon Shadow brings all Shadows, in the player\'s fight (they leave when it ends)', async () => {
		const w = await playerWorld();
		shows(w, { player: w.env.game.combat, gm: null });
		await w.h.summonFromCast(w.summonShadow, {});
		expect(fights(summonsOf(w.scene, w.actor))).toEqual([SEEN, SEEN, SEEN]);
		expect(w.warnings()).toEqual([]);
	});

	it('so do Swarming Shadows and The Consuming Dark', async () => {
		const w = await playerWorld({ level: 15 });
		shows(w, { player: w.env.game.combat, gm: null });
		await giveFeature(w.actor, 'Swarming Shadows');
		const shadow = placeShadow(w.env, w.scene, w.actor, [1, 1], { combatId: SEEN });
		const foe = placeEnemy(w.env, w.scene, 'Goblin', [3, 1]);
		await w.h.maybeSwarmFromMinionAttack(shadow, [{ terms: [{ faces: 12, results: [{ result: 12, active: true }] }] }], foe, w.scene);
		expect(fights(summonsOf(w.scene, w.actor))).toEqual([SEEN, SEEN]);
		const feature = await giveFeature(w.actor, 'The Consuming Dark');
		globalThis.canvas.tokens.controlled = [{ document: shadow }];
		await w.h.shadowmancerFeatureActivationBlocked(feature);
		await w.h.handleShadowmancerFeatureUsed(feature);
		expect(fights(summonsOf(w.scene, w.actor, 'greater-shadow'))).toEqual([SEEN]);
	});

	it('My Favored Pet outside combat stays one Shadow while the GM\'s page shows a fight', async () => {
		const w = await playerWorld();
		await giveFeature(w.actor, 'My Favored Pet');
		shows(w, { player: null, gm: w.env.game.combat });
		await expect(w.h.summonActivationBlocked(w.summonShadow)).resolves.toBe(false);
		await w.h.summonFromCast(w.summonShadow, {});
		expect(fights(summonsOf(w.scene, w.actor))).toEqual([null]);
	});

	it('My Favored Pet with no GM online: stopped before anything is paid', async () => {
		const w = await playerWorld({ gm: 'off' });
		await giveFeature(w.actor, 'My Favored Pet');
		shows(w, { player: null, gm: null });
		await expect(w.h.summonActivationBlocked(w.summonShadow)).resolves.toBe(true);
		expect(w.warnings()).toEqual([expect.stringMatching(/needs a GM online.*Nothing was spent/)]);
	});

	it('a GM\'s page that wakes up after the start time drops the request', async () => {
		const w = await playerWorld({ gm: 'silent' });
		const sent = w.env.ChatMessage.created.length;
		await w.h.askGM('summonFromCast', { itemUuid: w.summonShadow.uuid, sceneId: w.scene.id, combatId: SEEN }, { timeoutMs: 10 });
		const relay = w.env.ChatMessage.created[sent].flags[MODULE_ID].gmRelay;
		expect(relay.startBy).toBeGreaterThan(Date.now());
		const answers = [];
		const wake = async (startBy) => {
			w.asGM();
			const message = { author: w.env.users.player, flags: { [MODULE_ID]: { gmRelay: { ...relay, startBy } } }, delete: async (options) => answers.push(options.blueCodexRelayDone) };
			w.env.Hooks.callAll('createChatMessage', message);
			for (let i = 0; i < 20; i += 1) await w.env.flush();
		};
		await wake(Date.now() - 1);
		expect(w.made).toHaveLength(0);
		await wake(relay.startBy);
		expect(w.made).toHaveLength(3);
		expect(answers).toEqual([false, true]);
	});
});
