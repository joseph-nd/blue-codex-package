/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Item use on Nimble 0.12 — keep the `activate` wraps on the path of every use
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Until 0.11 every use of an item was one call: `actor.activateItem()` →
 * `item.activate()`. This module (and Nim+) wrap `activate` in some 30
 * places: ask something first, change the item in memory for the roll, do the
 * bookkeeping once the card exists.
 *
 * 0.12 splits a use in two. `item.prepareUse()` makes every refusal and choice
 * and changes nothing; the `finish()` it returns rolls, pays and posts the card.
 * `actor.activateItem()`, the Defend window, free uses and Use an Item steps
 * call those two directly, so nothing calls `item.activate()` any more and every
 * wrap on it is skipped without an error.
 *
 * This seam puts the wraps back: `prepareUse()` starts the wrapped `activate()`
 * chain and lets it run until the system's own part has its prepared use, then
 * hands that use out and keeps the chain waiting. The caller's `finish()` lets
 * the chain go on, so the code after `await original.call(this, options)` runs
 * with the real card, and its return value is what the caller gets:
 *
 *   prepareUse ──▶ wrap A ──▶ wrap B ──▶ system prepareUse ─┐ (chain waits)
 *        ▲                                                  │
 *        └────────────── { finish } ◀───────────────────────┘
 *   finish() ──▶ system finish ──▶ card ──▶ wrap B ──▶ wrap A ──▶ caller
 *
 * - A wrap that stops the use (returns before calling the original) makes
 *   `prepareUse()` return null: the use did not happen and costs nothing.
 * - A wrap that made the use itself and returns a card gives a prepared use
 *   whose `finish()` returns that card.
 * - A direct `item.activate()` runs the same wraps once, as before.
 * - A caller may drop a prepared use (a cancelled Defend window). The waiting
 *   chain then goes on as a cancelled use (`null`), so what a wrap changed in
 *   memory is put back: at the next own use of the same actor, or after
 *   `DROPPED_AFTER_MS`.
 *
 * Both modules carry this seam; the first one to load installs it (the marker is
 * a global symbol). It must be on the classes before the first `activate` wrap,
 * so it runs in this module's first `init` handler.
 */

const RUN = Symbol.for('nimble-modules.item-use.run');
const INSTALLED = Symbol.for('nimble-modules.item-use.installed');
const SYSTEM_PREPARE = Symbol.for('nimble-modules.item-use.prepare');

export const DROPPED_AFTER_MS = 120_000;
/** A wrap that asks something after a cancelled use must not block the next one. */
const UNWIND_CAP_MS = 1000;

/** Runs whose prepared use was handed out and not finished yet. */
const waiting = new Set();
/** item → the runs whose chain has not reached the system's part yet (for wraps that build new options). */
const starting = new WeakMap();

function takeRun(item, options) {
	const list = starting.get(item) ?? [];
	const run = options?.[RUN] ?? list.at(-1) ?? null;
	if (!run || run.taken) return null;
	run.taken = true;
	starting.set(
		item,
		list.filter((entry) => entry !== run),
	);
	return run;
}

function withoutRun(options) {
	if (!options || !(RUN in options)) return options ?? {};
	const { [RUN]: _run, ...rest } = options;
	return rest;
}

/** The system's own `prepareUse` of this item's class. */
function systemPrepare(item, options) {
	return (item[SYSTEM_PREPARE] ?? item.prepareUse).call(item, options);
}

/** A use the player starts, not one that another use, a card line or a step asks for. */
function isOwnUse(options) {
	return !options?.free && !options?.useChain?.length && !options?.answersCardId;
}

/**
 * End the actor's uses that were prepared and never finished, and let their wraps
 * unwind (they pop stacks and put values back) before the next use starts.
 */
async function dropWaiting(actor) {
	const dropped = [...waiting].filter((run) => run.actor === actor);
	if (dropped.length < 1) return;
	for (const run of dropped) run.drop();
	const cap = new Promise((resolve) => setTimeout(resolve, UNWIND_CAP_MS));
	await Promise.race([Promise.allSettled(dropped.map((run) => run.chain)), cap]);
}

/**
 * The end of the `activate` chain: the system's part of the use. In a chain that
 * `prepareUse()` started, it hands the prepared use out and waits for its finish.
 */
async function systemActivate(options = {}) {
	const run = takeRun(this, options);
	const use = await systemPrepare(this, withoutRun(options));
	if (!use) return null;
	return run ? run.handOver(use) : use.finish();
}

function startRun(item, options) {
	return new Promise((resolve, reject) => {
		const run = { actor: item.actor ?? null, taken: false };
		let handedOut = false;

		run.handOver = (use) =>
			new Promise((resume, fail) => {
				let finished = false;
				const timer = setTimeout(() => run.drop(), DROPPED_AFTER_MS);
				timer?.unref?.();
				run.drop = () => {
					if (finished) return;
					finished = true;
					clearTimeout(timer);
					waiting.delete(run);
					resume(null);
				};
				waiting.add(run);
				handedOut = true;
				resolve({
					...use,
					finish: async () => {
						// Dropped meanwhile: its chain already ended as cancelled, so only the use itself is left.
						if (finished) return use.finish();
						finished = true;
						clearTimeout(timer);
						waiting.delete(run);
						try {
							resume(await use.finish());
						} catch (error) {
							fail(error);
						}
						return run.chain;
					},
				});
			});

		starting.set(item, [...(starting.get(item) ?? []), run]);
		run.chain = Promise.resolve().then(() => item.activate({ ...options, [RUN]: run }));
		run.chain.then(
			(card) => {
				starting.set(
					item,
					(starting.get(item) ?? []).filter((entry) => entry !== run),
				);
				if (!handedOut) resolve(card ? { finish: async () => card } : null);
			},
			(error) => {
				starting.set(
					item,
					(starting.get(item) ?? []).filter((entry) => entry !== run),
				);
				if (!handedOut) reject(error);
			},
		);
	});
}

async function prepareUseWithWraps(options = {}) {
	// A form makes this item unusable, or nothing wraps this class: the system answers.
	if (this.unusable || this.activate === systemActivate) return systemPrepare(this, options);
	if (isOwnUse(options)) await dropWaiting(this.actor ?? null);
	return startRun(this, options);
}

/**
 * Install the seam on the system's item classes. No-op (false) on a system
 * without `prepareUse` (0.11 and older), or when it is already installed.
 */
export function installItemUseSeam(classes = CONFIG?.NIMBLE?.Item?.documentClasses) {
	const base = classes?.base?.prototype;
	if (typeof base?.prepareUse !== 'function' || base[INSTALLED]) return false;

	const define = (proto, key, value) =>
		Object.defineProperty(proto, key, { value, configurable: true, writable: true, enumerable: false });

	define(base, 'activate', systemActivate);
	for (const [kind, documentClass] of Object.entries(classes)) {
		const proto = documentClass?.prototype;
		if (kind === 'base' || typeof proto?.prepareUse !== 'function' || Object.hasOwn(proto, SYSTEM_PREPARE)) continue;
		// The class's own override, or the base one. The base method itself stays as it is: overrides call it as `super`.
		define(proto, SYSTEM_PREPARE, proto.prepareUse);
		define(proto, 'prepareUse', prepareUseWithWraps);
	}
	define(base, INSTALLED, true);
	return true;
}

function install() {
	try {
		installItemUseSeam();
	} catch (error) {
		console.error('[blue-codex-package] Could not keep the item automation on the system\'s use path', error);
	}
}

Hooks.once('init', install);
// Only when the system's classes were not there at `init` yet; a no-op otherwise.
Hooks.once('setup', install);
