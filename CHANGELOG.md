# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.14.0] - 2026-12-24

### Changed
- **Blue Codex now needs Nimble 0.12.0.** Nimble 0.12 changes your world's data when you first open the world, and there
  is no way back: back up your world first.

### Fixed
- **A Specter can cast its tiered spells.** Nimble refused all of them as "above your highest unlocked spell tier (0)".
- **Fiendish Boon counts once.** Nimble 0.12's world update adds the invocation's effects to heroes who already had them
  from Blue Codex: two abilities raised and 2 Hit Dice lost. The extra pair goes, and the ability you chose stays.
- **Codex Luminaries and Champions get the right number of picks** on Nim+'s Shepherd and Commander. They were offered
  extra Sacred Graces and Combat Tactics at levels where those classes give none. Extra picks already on a hero stay
  until you remove them.
- **Spells that a feature names arrive as their Codex version** (We'll ALL Burn! gives Pyroclasm) with Codex magic on.
- **Shadowmancer:** Shadow Spear has advantage against a Prone target (it was a straight roll), The Consuming Dark and
  Divine Bestowal of Nim+'s pacts work on Codex Shadows, and Shadowfrost no longer puts Slowed on twice.
- **Players can summon without the GM's help** (a GM must be online): Summon Shadow, both Lifebinding Spirits, Reanimated
  Soul, Eldritch Usurper, The Consuming Dark and Swarming Shadows put their token on the scene, and the player owns it.
  Before, a player paid the cost and nothing appeared. Spirits and minions also leave the scene when a player recasts,
  rests or uses the last heal.
- **A Safe Rest** ends the Lifebinding Spirit of the hero who rests, not everybody's.
- **Vicious Mockery's** mark and the Specter's Lingering button work for players. Lingering no longer costs mana when
  the creature is gone.
- **Leeching Dark** heals you when its damage drops a hero to 0 HP.
- **Path of the Lycan:** Feral Pounce counts your movement when the GM is watching the scene.
- **The Skald's Battle Hymn** ends without an error on the GM's screen.
- **Engineer:** recalling a turret with the Tool Wrench always gives its scrap back, and Auto Deploy! works whichever GM
  starts the fight.
- **Deadeye:** Nim+'s Impossible Angle (Tools of the Trickshot) is no longer taken for the Deadeye's and makes no attack.
- **"Refresh Codex class content"** is back in the menu of Nimble's new character sheet.
- **Item texts** no longer show codes like "&middot;" in the inventory.
- **Updraft's** Restrained effect has its icon.

## [0.13.2] - 2026-12-05

### Fixed
- **Herald of Swords: Blade Dancer uses WIL for melee weapons too.** A melee weapon that adds DEX to its damage
  (Dagger, Rapier, Short Sword, Scimitar, Sickle, Twinblade, Whip) adds the higher of DEX and WIL instead, on the
  sheet, in the roll window and in the roll. Ranged weapons keep DEX, and STR weapons are unchanged.

## [0.13.1] - 2026-12-05

### Fixed
- **Herald of Swords: Blade Dancer adds WIL to Armor.** "You can use WIL instead of DEX for melee weapons and
  Armor": when your WIL is higher, your Armor uses it wherever it would use DEX. That is all of it unarmored or in
  cloth and leather, up to 2 in mail, and none in plate. It never lowers your Armor, and the Armor breakdown names
  Blade Dancer. Melee weapons still use their own stat for now.
- **Circle of Hunger: The Hunger works like the other Direbeast forms** with Nim+ 0.21.0, which runs the forms. It
  costs 1 action and a Direbeast Form charge, is marked ACTIVE, and puts Claws and Bite on the sheet as separate
  attacks while it lasts.

## [0.13.0] - 2026-11-27

### Changed
- **Blue Codex now needs Nimble 0.11.0.** Nimble 0.11 rebuilt effects, reactions, the roll windows and the character
  sheet, and it changes your world's data (its World Migration window asks first; back up your world). Blue Codex's
  compendiums are in the new format, and its content sync and class-content refresh now bring each spell's and
  feature's effects along to the copies your characters own.
- **Defend spells are Defend options** (Frost Shield, Spark Counter, Flame Targe, Shield of Justice, Wind Barrier): pick
  them in Nimble's Defend window, which Defends and casts at once.

### Fixed
- **Conditions from Codex spells and features apply again** (Ice Ray, Deathly Cry, Spark Counter, Death Shackle,
  Enfeebling Blood, Howl in the Night, Electro Baton…): the old condition steps are Apply Effect steps with the
  condition as an effect. Shadowfrost's Slowed and King of Fires' Smoldering land again.
- **Codex Berserker on Nimble 0.11:** Immolating Fury (Ablaze), Beast Form and Soul Forged are item effects; Ablaze
  ends when Raging ends; the Codex features that fire on Rage (Ablaze offer, Battle Hymn, Thunderous Bellow, Flaming
  Heart) fire again, free Rages included.
- **Codex rows in the roll and cast windows are back** (Deadeye, Shadowrime, Pilfered Power notices), and the sheet-open
  repair (granted features, school sync, Dark Knowledge) runs on Nimble's new character sheet too.
- Codex spells take Nimble 0.11's automation where the Blue design matches (Enchant Weapon, Seething Storm,
  Electrocharge, Fly, Dread Visage, Dragonform, Frost Shield…), Arc Lightning and Razor Wind are one shared attack
  (0.11 multi-target attacks cannot crit or miss otherwise), and saving throws use 0.11's save field.

## [0.12.3] - 2026-11-20

### Fixed
- **Spells you drag onto a sheet are never blocked.** With Codex magic on, a core or Nim+ spell dragged onto a character
  could be refused ("Blocked necrotic spell … not among this subclass's chosen schools") if the sheet was in the middle
  of a level-up check, for example with the level-up window open or the "Missing level choices" banner refreshing. The
  subclass's chosen schools only steer the spells a level-up grants by itself: anything you add by hand now lands,
  whatever its school or tier.

## [0.12.2] - 2026-11-20

### Fixed
- **Nim+'s Circle of Venom & Web swaps a school under Codex magic.** Deadly Nature ("replace your lightning or wind
  school with necrotic") now asks which of Lightning or Wind to keep and which Book of Ruin school (Shadow, Death,
  Blood or Curse) replaces the other. Later level-ups grant the two chosen schools. With Codex magic off, Nim+ handles
  it with the official Necrotic school instead.
- **School swaps no longer hand out another class's spells.** A subclass school swap granted every Codex spell of the
  school, so a Stormshifter taking Shadow got the Shadowmancer's Shadow Blast, Summon Shadow and Command Shadows, and
  a caster keeping Wind got the Songweaver's Vicious Mockery. Class-restricted spells are now skipped, as in the
  level-up window.
- **The spell-school prompt shows on one screen.** Every GM also owns each character, so a player's level-up opened
  the "Spell Schools" prompt on every GM's screen too, and a later answer there overwrote the player's choice. The
  prompt now opens only for whoever made the level-up, and an answer given after another one is ignored.

## [0.12.1] - 2026-11-13

### Fixed
- **Damage on a save no longer misses or crits.** Leeching Dark, Pyroclasm, Lightning Bolt and the other spells that deal damage on a failed save
  (15 in all), plus Blaze Breaker, Air Dash, Creeping Ice, Ocean's Prison, Hidden Mine and the Rocket Turret, were rolled like attacks: a 1 on the
  first die called the spell a miss and a max roll a crit. They now never miss or crit. Spells already on character sheets are fixed by Nim+ 0.17.2;
  without Nim+, drag a fresh copy from the compendium.

## [0.12.0] - 2026-11-06

### Changed
- **Core and Nim+ spells can be added by hand under Codex magic.** Dragging an official or Nim+ spell onto a character sheet now works, so a player
  who prefers the core Rebuke can delete the Codex one and swap it in, or keep both. A swapped-out Codex spell stays out at later level-ups, and every
  other automatic grant still gives Codex spells.

### Fixed
- **Safe Rest and Field Rest now offer your Codex subclass options.** A Deadeye's Hamstringer or a Skald's Savage Arsenal picks could not be
  chosen in the rest window, and ones you already held did not count as held.

## [0.11.0] - 2026-10-09

### Changed
- **Codex Ice school follows Core Books 3.0: Omenrime replaces Cryosleep.** Owned Cryosleep copies become Omenrime on
  the next GM load (same id; a report card lists them).
- **Command Shadows is a plain spell**: the Shadows no longer join the combat tracker for the attack (that was
  glitchy). A dialog asks how many Shadows attack each target, pre-filled with the Shadows on the table and free to
  change; each Shadow's attack is rolled as its own row (never crits, a 1 misses) on the minion attack card, one card per
  target. No Shadows or no target no longer blocks the cast, and an empty 1/turn counter only warns. Move the Shadows by
  hand and rule on Reach at the table. Shadow Rush asks how many of them Rush (max damage, then the Shadow dies);
  Swarming Shadows, Hungering Shadows and Master of Nightfrost still trigger on a maxed row. Shadow combatants left by
  older versions are still removed when the world loads.
- **Command Shadows** skips the system's "Activate Command Shadows" roll window: only the count dialog remains. The
  minion card is titled "Shadows → <target>", the name columns are wider, and Shadow Rush rows read "Rush" with a
  purple marker.
- Token swaps (Defense Mechanism, summon place swaps) move tokens with v14's `displace` movement instead of the
  deprecated `teleport` option.

### Added
- **Leeching Dark** heals the caster: after Apply Damage, the caster regains the HP the target actually lost (after
  armor, save halving and overkill; capped at max HP), with an Undo. One heal per target.
- **Master of Nightfrost** (Pact of the Abyssal Depths, L3): when Shadow Blast or a Shadow rolls the max on its
  primary die, the Shadowmancer's temp HP rise to INT+LVL (temp HP don't stack, so a higher amount is kept). Works on Codex Shadows (single and group attacks) and Shadow Blast;
  with both modules active, a Shadow Blast grants once.
- **Shadowfrost** (Pact of the Abyssal Depths, L7): Shadow Blast's card now offers Slowed on a hit for a Shadowmancer
  with the feature. With Nim+ also active, Slowed is only added once.

### Fixed
- **Pilfered Power has one counter.** With Nim+ active, a Shadowmancer's casts spend Nim+'s *Pilfered Power* pool
  (with Undo) and overdraft against it; mana is no longer spent or relabelled as Pilfered Power. Without Nim+ the old
  mana model is unchanged.
- **Shadowrime** (Pact of the Abyssal Depths): casting Rimeblades or Omenrime offers "Expend 10 temp HP instead of
  Pilfering Power" in the cast dialog (disabled under 10 temp HP), with Undo. Shadow Blast's Slowed also works under the
  3.0 name Shadowrime.
- **Weapon attacks no longer run Blue's pre-attack steps twice**, so Hyperfixation (and other pre-attack bonuses) add
  +1 advantage once instead of twice.
- **Master of Nightfrost** now triggers on Shadow Blast: the max-face check reads the serialized rolls the system hands
  to item-use hooks, and the system's and Nim+'s Shadow Blast copies (no identifier) are recognised too.
- **Swarming Shadows** places the new Shadow next to a Large or bigger target's footprint, never inside it.
- **Command Shadows** reads (1/round) as in 3.0; owned copies get the new counter label on the next GM load.
- **"Missing level choices"** no longer appears for Blue picks (Underhanded Abilities and every other Blue pool): the
  check now counts them like the level-up window does.
- **Empowered Companion** reaches the Codex Lifebinding Spirit: Mend adds +WIL, Harm adds +STR against Undead.
- **Ricochet Shot** spends one use per hit: the offer can't be clicked twice, and a hit is offered Ricochet only once (a
  second offer used to open after the first ricochet resolved). Press the Advantage's free attack no longer runs the
  follow-ups either.

## [0.10.0] - 2026-09-30

Class automation pass for the Blue's Codex classes and subclasses, played L1→L20 in Foundry. Every spend the module
makes posts an Undo card; counters stay hand-correctable. Uses the Nim+ 0.13.0 APIs when Nim+ is active and falls back
to reminder notes without it. Existing characters pick up the new rules through the automatic content refresh.

### Added
- **Tools of the Deadeye**
  - Ricochet Shot, Interceptive Shot and Impossible Angle have counters.
  - Ricochet rolls one Sneak Attack die against a second target.
  - Interceptive Shot gives the attacker disadvantage and offers a free thrown attack if it misses.
  - Impossible Angle gives a maximized Sneak Attack.
  - Hamstringer and Temple Strike appear as Sneak Attack options.
  - Press the Advantage makes one free follow-up attack.
  - Improviser grants an Improvised Weapon, and Master Thrower adds +4 thrown range.
- **Shadowmancer (Codex magic)**
  - Fallen Shadows (0 HP) are removed automatically, with an Undo, and no longer count toward the limit.
  - Know Your Limits raises the cap to INT+WIL and gives a free Shadow at turn start.
  - Hyperfixation and Shadow Spear set advantage automatically.
  - Shadow Blast now matches the official 0.2 card: 1d12+DEX (1/round), +1d12 every 5 levels, one target (was 1d12+KEY with +1 blast every 5 levels).
  - Greedy Pact: STR save and warning before the cast, and the backlash has an Undo.
  - Armor of Shadows, Hungering Shadows, Dire Shadows and Shadow Rush are automated.
  - My Favored Pet: one Shadow stays after combat.
  - Eldritch Usurper summons a Greater Shadow that bursts into 5 Shadows when it dies.
  - Pact of the Id: Defense Mechanism swaps places with a Shadow. Unified Psyche plans all your Shadows in one dialog.
- **Engineer**
  - Players deploy and fire their own turrets with no GM click.
  - Deploying, firing and specials charge the Engineer's actions. The turret fires on deploy.
  - New Activate Turret and Reload actions; "Reload & fire" when a firearm is empty.
  - Alchemist Enhanced Formula and Potent Concoction are automated.
  - Mechanist Coordinated Assault; Electro Baton Charged; Flamethrower Smoldering.
  - Counters for limited features.
  - New characters start with full Toolbelt scraps and an equipped Pistol. A deploy with no scrap warns and asks first.
- **Berserker paths: Skald, Lycan, Cinderheart**
  - Battle Hymn verses and Warrior Poet.
  - Bite and Claws weapons, Beast Form, Apex Lycan, Lunar Regeneration, Howl in the Night and Feral Pounce.
  - The Ablaze state with its burns and aura, Blaze Breaker, Heat of the Soul, King of Fires and Flames of War.
  - Counters for Cleansing Fire, Phoenix Rising and Warrior Poet.
- **Commander paths: Broken, Watch, Bringer**
  - Native counters for their limited features.
  - Corrected action costs.
  - A Javelin of Light weapon item. Automation of these paths' tactics comes next.
- **Oathsworn**: a Master of Radiance note explains why the Codex offers no radiant utility pick.
- **Starting pools**: without Nim+, Codex pools on a newly created character start full.

### Changed
- **Nimble system 0.9: Pilfered Power is the system's.** The system now runs the Shadowmancer's Pilfered Power as a
  charge pool: 1 charge per tiered cast, always at the highest tier, and a half-max-HP backlash when it runs out (up to
  level 11). Its spell-tier ladder now comes from the class's own features. Blue Codex's older mana-based version
  steps aside when the system declares it. On system 0.9 that version would have dealt the backlash on every tiered
  cast, because the Shadowmancer no longer has mana. What Blue Codex keeps doing:
  - **Hungering Shadows:** the free cast gives back the Pilfered Power charge the system took. With an empty pool it tops
    the pool up first, so the system doesn't count an overdraft; a cancelled cast undoes the top-up.
  - **Greedy Pact:** the STR save is still rolled before the cast. After the system's backlash, the HP above what the save
    allows comes back (10–19: only 10 damage; 20+: none, and the spell is cast 1 tier higher). From level 12 the system
    leaves the backlash to the table, so no save is rolled.
  - The sheet and token "Pilfered Power" mana reskin is only used on older systems; on 0.9 the pool shows in the sheet
    header.
  - Known gap: with DEX 0 or lower, the Pilfered Power pool holds 0, so there's nothing to top up. A Hungering Shadows
    free cast then still triggers the system's overdraft; give the HP back by hand.

### Fixed
- Engineer:
  - Fumigate no longer hits allies.
  - Kinetic Stabilizers requires equipped mail.
  - Jumpstart can't be farmed by re-rolling Initiative.
  - Overflow's temp HP equals its healing.
- Deadeye Interceptive Shot now uses a valid reaction cost.
- Lycan and Skald features use STR where the text says STR.

## [0.9.1] - 2026-09-24

### Added
- **Codex Command Shadows**: a Shadowmancer-only Shadow cantrip (1 Action, 1/turn): all your Shadows move 6, then attack. It follows the Nimble 0.2 split of Summon Shadow. Every Shadowmancer learns it at level 1 with Summon Shadow, with or without Nim+ and with its 0.2 playtest on or off. With the playtest on, the Nim+ Command Shadows becomes this spell.
  - **Automated.** Target the creature(s), then cast. Every Shadow you summoned on the scene attacks its target through the system's minion group attack, one group attack per target. The Shadows join the combat tracker only for that attack and leave it right after, so they never take turns of their own and can be commanded every turn. With several targets, a dialog assigns each Shadow to a target, pre-filled with an even split; Cancel does nothing. Pact features such as Swarming Shadows see these attacks like any group attack.
  - Tokens are not moved and distance is not checked: every Shadow attacks, and the card says each Shadow may move 6 before attacking. The target dialog shows each Shadow's distance as a hint.
  - **1/turn** in combat, tracked by a *Command Shadows (1/turn)* counter on the spell. The counter refills at the start of your turn and can be adjusted on the sheet; each spend posts an Undo card. Outside combat there is no limit, and each Shadow rolls its own attack.
  - With no target or no Shadow, the cast is cancelled with a warning and costs nothing.
  - Shadow combatants left in a running combat by an earlier 0.9.1 build are removed when the GM loads the world, or at the next Command Shadows.
- **Existing Shadowmancers get Command Shadows automatically.** The Codex content sync runs once when the GM loads the world, with a toast and a chat card and no popup. It adds the spell to every Shadowmancer who has the Codex Summon Shadow but not Command Shadows. *Refresh Codex class content* on the sheet header does the same for one character.

### Changed
- **Codex Summon Shadow** no longer describes the "command all your Shadows" action, since that is now Command Shadows. Owned copies are updated by the content sync.
- The content sync now also runs again within the same module version when the Codex needs it. This time it runs because of Command Shadows, even in a world that already ran the 0.9.1 sync.

### Fixed
- **An empty Codex spells pack no longer leaves a Shadowmancer or Shepherd with no spells.** This happens when the packs are rebuilt while Foundry is running. These two classes learn a Codex school (Shadow, Death) instead of official necrotic, and official necrotic was blocked even when the Codex had no spells of that school. They now keep the official necrotic spells when the Codex school is missing. Every other school already worked this way: a Mage falls back to the official fire spells. The GM sees one warning per session that the Codex spells pack is empty or unavailable and official spells are used. When the pack is repaired, the character's next level-up, or opening its sheet, swaps the official spells for the Codex ones.
- New console helpers: `blueCodex.codexSpellStatus()` shows which Codex schools the pack provides and whether the Shadowmancer/Shepherd swap is active; `blueCodex.refreshCodexSpellCoverage()` re-reads the pack.

## [0.9.0] - 2026-09-24

**Works with the Nim+ 0.12.0 playtest classes.** Nim+ 0.12.0 can replace the core classes with the Nimble 0.2 playtest versions (its world setting *Use Nimble 0.2 playtest core classes*). Blue's Codex now recognises those 0.2 copies. With nim-plus not installed, or with its setting off, nothing changes.

### Added
- **Codex Lifebinding Spirit**: our 0.2-compatible version of the spirit. In 0.2 the Shepherd's Lifebinding Spirit is a class ability, not a tier-1 mana spell. With Codex magic on and Nim+ 0.2 active, *My Buddy!* grants this Shepherd-only cantrip instead:
  - no mana cost; max 1 spirit, and recasting replaces it;
  - Harm: 1d8+STR, ignores armor, +STR every 5 levels;
  - Mend: WIL d20.
  - The seven Codex bonus commands are kept. Each one spends a charge from the same visible **Mend** counter as *My Buddy!*, with an Undo card.
  - Existing Shepherds are converted automatically (see *Changed*), or on demand through **Refresh Codex class content**. This works in both directions. The Mend counter is never touched.
- **Codex spells stay in sync with the packs.** When a Codex spell changes in an update (like Summon Shadow below), the copies characters already own are updated in place: text, icon, activation, tier, school, properties, rules and Codex automation. Nothing to re-add, and nothing is deleted: each spell keeps its id, its counters and other modules' flags, and spells whose pack entry is gone are left alone. The active GM's client runs it automatically once per module version and shows a notification listing what changed (details in the console and in a GM-only chat card). You can also run it any time with `blueCodex.syncCodexContent()`, or for one character with **Refresh Codex class content** in the sheet header (now shown for any character that owns Codex spells).
- **Compendium folder.** All Blue's Codex compendiums are grouped in a "Blue's Codex" sidebar folder.
- **Pilfered Power on the token.** A Shadowmancer's mana bar on the map (Nimble's token resource bar) uses the same shadow-violet as its sheet instead of the default blue. Other bars and other classes keep the core colors.

### Changed
- **Class-content refresh and the Lifebinding Spirit conversion apply automatically with a toast instead of a confirmation popup.** Same pattern as the Codex content sync and Nim+'s class migration:
  - **Refresh Codex class content** (sheet header, or `blueCodex.refreshClassContent(actor)`) applies at once. `{ dryRun: true }` posts the card and writes nothing.
  - On load, the active GM's client refreshes every stale Engineer/Specter character and converts every mismatched Shepherd spirit, once per module version, right after the Codex spell sync. This replaces the old "stale characters" card with its Refresh buttons.
  - When a Shepherd's rules change mid-session (e.g. Nim+'s class migration), the active GM's client converts the Lifebinding Spirit automatically (the new spell is created before the old one is removed). This replaces the "Review & convert" card.
  - Each run shows a notification and whispers the GMs (and the character's owners, for a sheet run) a chat card listing every change, including every removed item. Details also go to the console. Errors are caught and listed in the notification and the card.
  - Ids, charge-pool counters, quantities, equipped state and choices are kept. Buttons on older cards are removed.
- **Nim+ 0.2 copies count as the official cards they replace.**
  - The Codex spell rewrite and the official-spell filter apply to them too, so a Shadowmancer, Mage, Songweaver, Stormshifter, Oathsworn or Shepherd no longer gets both the Nim+ spells and the Codex spells.
  - The 0.2 **Command Shadows** cantrip is dropped under Codex magic, because the Codex Summon Shadow already includes the command action.
- **Empowered Companion (0.2)** no longer applies the old +1 mana / d20 boost to the spirit.
- **Swarming Shadows (0.2)** ignores the shadow cap, as the 0.2 text says.
- **Summon Shadow follows the Nimble 0.2 rule.** It summons 1 adjacent Shadow (a d12 minion), plus 1 more every 5 levels, up to your **Shadow Limit** of INT Shadows. There is no longer a level cap, and the old "+1 Reach every 5 levels" is gone. The Codex command action (Move 6, Attack 1d12 each) is unchanged. Summon Shadow copies characters already own follow the new rule too, without re-adding the spell.

### Fixed
- **Shadowmancer spell grants follow the Shadowmancer ladder.** The Codex school grants used the generic caster rule (tier T at level 2·T), so a level-4 Shadowmancer was handed tier-2 spells a level early. Grants now use the same ladder as its casting cap: tier 1 at 2, then 5, 7, 10, 13, 16 and 19. Spells a character already received early are not removed; delete them by hand.
- **libWrapper.** The compendium-index patch (spell-grant filter) now registers through libWrapper when libWrapper is installed. This clears the "Blue Codex Package and Nim+ Package modify the same functionality" warning.

### Known issues
- Nim+ and Blue's Codex both ship a Stormshifter subclass with the identifier `circle-of-spores`. A Nim+ Circle of Spores character picks up the Codex Nature-school rule.
- Codex Luminary features that count "mana spent to summon" the spirit use the remaining Mend charges with the 0.2 spirit. They are text-only (`[M]`).

## [0.8.0] - 2026-09-24

**Heroes.** The two Blue's Codex classes, ported with as much automation as the Nimble system reliably supports. Ancestries, backgrounds and the bestiary are still to come.

### Added
- **Engineer** class (levels 1–20) with the **Alchemist**, **Mechanist** and **Scrapper** subclasses, 34 equipment items (firearms, weapon kits, gadgets) and 6 turret companion actors. Kit Training (levels 1/5/9) and Gadgeteer (even levels 2–20) open pick dialogs that grant the chosen kit or gadget as an owned item.
- **Turret automation.** *Turret Deployed!* asks which known turret to place (the rifle, plus one turret picked at each of levels 7/11/15), spends 1 Toolbelt scrap (or the free *Testing In Progress!* deploy), enforces 1 deploy per turn (shift-click overrides; *Master Technician* removes the limit) and the turret cap (1, or 2 with *Master Technician*) by dismissing the oldest, and expires turrets when combat ends. Turrets scale from the Engineer at spawn (INT dice, +INT, *Overclocked*, the Engineer's save DC; the rifle's Rapid Fire rolls INT attacks), are destroyed only by a single hit of at least LVL (2×LVL with *Extra Plating*), and their Toolbelt specials spend scrap and destroy the turret after a confirmation (*Optimized Activation* keeps it). *Targeting Matrix* gives the next attack against a creature a turret damaged advantage; the *Tool Wrench* recalls a turret and refunds its scrap. *Auto Deploy!* places a free rifle turret automatically when combat starts (or when the Engineer joins a running combat), once per combat, not counting toward the cap.
- **Specter** class (levels 1–20) with the **Eidolon of Defiance / Iron / Rage / Reanimation / Suffering** subclasses. Soul Sculpting (levels 2/6/9/13/17) grants picks from a 20-feature pool; *Dark Knowledge* lets the Specter choose 2 of shadow/death/blood/curse as their spell schools, and the Eidolon of Rage adds a choice of fire or lightning (max 3 schools).
- **Engineer resources on the sheet.** Toolbelt scrap ((INT+STR)×2, refilled on Safe Rest; *Jumpstart* and *Ether Capacitator* refill/extend it), firearm ammo, and every once-per-rest/per-day feature are native charge counters. Gadgets, kit Toolbelt options and gadget Toolbelt upgrades spend scrap automatically and carry their real effects (damage, saves, conditions, healing); kits scale with level.
- **Soul Touched workflow.** Soul Twist rolls its soul-power cold damage and marks the target; each Rite is its own item (Ruin, Haunt, Protect and every subclass Rite option) that checks for the mark (warns, never blocks) and removes it afterwards (1 target, 2 with *Master of the Veil*). At the end of a marked enemy's turn the GM gets a save card (WIL or the *Soul of Suffering* stat, *Soothing* disadvantage) that applies Agony, Dissonance, Earthbind and Rotting Flesh on a success. *Frozen Touch* / *Jinxed* add their condition while marked, *Reclaim Essence* heals, *Lingering* re-marks for 1 mana, *Soul Taker* / *Bloodsong* grant a Free Soul Twist, *Dying Surge* makes Soul Twist free while dying. *Pierce the Veil* grants its Utility spells, *Iron Armory* its proficiencies.
- **Reanimated Soul** (Eidolon of Reanimation) is a 1-action Soul Twist that summons one Undead Minion per soul-power die, capped at min(STR, level); minions arrive Soul Touched.
- **Undo for every automatic spend.** Whenever the module spends or grants a resource, removes a mark, heals, or destroys a turret, it posts a chat card with an **Undo** button (for the GM and the character's owners; a player's click is relayed to the GM). Every counter can also be corrected by clicking it on the sheet. Destructive steps (turret specials, recalls, minion removal, dropping spells on a school re-pick) ask first.
- **Refresh class content** for characters created before the automation pass: `blueCodex.refreshClassContent(game.user.character)` (a GM can use `blueCodex.refreshClassContent(canvas.tokens.controlled[0].actor)`; add `{ dryRun: true }` to preview without writing), or the Engineer/Specter character sheet's header menu entry *Refresh Codex class content*. It re-copies rules, activation, description and icon from the packs onto owned Engineer/Specter features, gadgets, kits and firearms, and adds granted items the character is missing (Rite options, kit Toolbelt options, gadget Toolbelt features). Charge-pool counters, quantities, equipped state and choices are kept; gadgets are set equipped. It shows a preview first, posts a chat summary, and is safe to run twice. On load the GM gets a whispered list of characters that need it, with a Refresh button for each.
- Custom icons for every class, feature, item and companion listed above, plus emblem badges for all 8 subclasses (brass cog-plate for the Engineer, pewter soul-disc for the Specter).

### Fixed
- Specter mana uses INT (was the higher of INT/STR).
- Dark Knowledge schools can no longer be dropped by the Eidolon of Rage school prompt, and a dismissed Dark Knowledge dialog no longer loses spell grants.
- The Codex spell schools survive a GM saving the system's custom spell schools.

### Notes
- Positional effects (pushes, terrain, adjacency), ally-side buffs and spell-targeting rewrites stay manual (`[M]` lines in the descriptions).

## [0.7.0] - 2026-09-04

**Foundry VTT v14.** The Nimble system moved to Foundry v14 in 0.9.0 (and now requires it), so this module follows. Verified live on Foundry 14.367 + Nimble 0.9.0: every pack loads with no validation errors, the spell-tier badges render, spells cast, and the Shadowmancer's forced-upcast cast dialog still finds the system's dialog and hides the native mana slider.

### Changed
- **Requires Foundry VTT v14 and Nimble ≥ 0.9.0.** The manifest's compatibility block now reads minimum 14 / verified 14.367 with no maximum; Foundry v14 refused the old `maximum: 13` manifest and left the module disabled without an error.

## [0.6.0] - 2026-08-07

**The cast dialog, made usable for the Shadowmancer and honest about upcasts.**
A class that always casts at its highest tier was having its whole dialog
answered for it, and 57 spells described an upcast the dialog had no way to
offer. Plus one deliberate balance change to *Grasping Shadows*.

### Changed

- **Grasping Shadows deals 2d12 instead of 3d12** (shadow, tier 1). This is
  the module's first deliberate departure from the published text, made on a
  GM's call rather than to correct a porting error: at 3d12 that can't miss,
  a tier-1 spell available at level 2 dealt 75% of the damage of *Writhing
  Dark* — the tier-6 shadow spell — for one action instead of two and no
  concentration, on top of Restraining the target. At 2d12 it averages 13,
  which still leads every other 1-action tier-1 spell that can't miss
  (*Seiche*, 2d10) and sits alongside the 2-action *Arc Lightning* (3d8).
  Everything else about the spell is untouched, including the upcast.
- **Every spell that describes an upcast now offers it in the cast dialog.**
  The system draws upcast options as radio buttons only for spells whose
  `scaling.mode` is `upcastChoice` with a populated `choices` array; 57 spells
  described their upcast in prose only, so the player saw a mana slider with
  nothing to say what spending the mana would do. All 57 were converted, and
  every tier-1-and-up spell carrying upcast text — 122 of them — now names its
  options. Labels are drawn from the zine's own wording.
  - Options are only split apart where the text says "or". A clause joined by
    "and" stays one option, because splitting it would let the player take half
    an upcast; a conditional rider ("if 5+ mana is spent, …") is not an option
    at all, since it happens on its own.
  - **No mechanics were added or removed.** In `upcastChoice` mode the system
    applies the selected choice's deltas and ignores the spell's top-level
    ones, so each of the 31 spells that already automated its upcast had that
    delta moved into the option it implements — verified against the previous
    revision, with none dropped. Options with no existing automation are
    labels only for now, which is most of them: flat `+N HP` healing, Armor,
    speed and multiplier bonuses have no operation in the system's vocabulary
    to express them.

### Fixed

- **A Shadowmancer's cast dialog no longer closes before it can be used.** The
  class always casts at its highest available tier, and that rule was being
  enforced by answering the whole dialog on the player's behalf the instant it
  rendered — so the window vanished, taking with it every other decision it
  carries: advantage and disadvantage, situational modifiers, the primary-die
  fields, and which upcast option to take. The dialog now opens and waits. Only
  the tier is still forced, by intercepting the player's own submission on its
  way past, so everything else they chose survives. In place of the system's
  mana slider — which offers a choice this class does not have, and whose
  option radios only appear once it has been dragged — the dialog shows the
  tier being cast at and, when the spell's upcast has real alternatives, the
  radio group to pick one. If the system's markup ever moves, nothing is
  injected and the cast still works.

### Known issues

- **If the upcast section is missing entirely, check the character, not the
  spell.** The system only draws it when
  `min(mana.current, highestUnlockedSpellTier) > spell.tier`. That tier cap is
  a *stored* field assigned with `??=`, so once anything writes a number to it
  — including one click of the +/- stepper on the sheet's Settings tab — it is
  pinned there and never recomputed on level-up. A character showing a cap of 1
  cannot upcast anything, with no warning. Fix it with **Settings tab → Reset
  spell tier**. This is system behaviour, not something this module sets:
  the module's own cap override is gated to Shadowmancers.

## [0.5.0] - 2026-07-22

### Added

- **Fiendish Boon automation.** Picking the Shadowmancer Greater Invocation
  *Fiendish Boon* now prompts for DEX or INT, applies the +1 ability bonus
  and the −1 maximum Hit Die as native rules on the feature (so they follow
  the character automatically, including across level-ups), and works
  retroactively for characters who already own an un-automated copy the
  next time their sheet opens. Each additional copy taken prompts again.
- **Pilfered Power character sheet.** The Shadowmancer's sheet no longer
  says "Mana": the resource is relabeled **Pilfered Power** with a crescent
  moon icon and a shadow-violet bar, matching the class's own casting
  identity. Presentation only — the underlying resource is unchanged, so
  all casting automation still works, and other classes' sheets are
  untouched.

### Fixed

- **Level-1 Shadowmancers no longer receive every shadow cantrip.** Two
  stacked bugs granted all five: the level-1 feature's two spell grants
  (Shadow Blast, Summon Shadow) were being widened into a whole-school
  grant, and the character-creation flow could re-grant the full cantrip
  school in the window between the class landing on the sheet and its
  spells arriving. A fresh Shadowmancer now starts with exactly Shadow
  Blast and Summon Shadow; the remaining cantrips and tier-1 spells still
  arrive at level 2 as before. (Characters created while the bug was live
  keep the extra cantrips — delete them or recreate the character.)
- **"Item does not exist" errors when leveling a school-swap caster.** The
  temporary spell-grant carrier used during a swap subclass's level-up
  could be deleted twice (the level-up's own cleanup racing the stale-item
  sweep), throwing red error toasts. The cleanup is now ordered and
  guarded, and a harmlessly lost race no longer reports an error.

## [0.4.0] - 2026-07-21

### Added

- **Shadow Magus automation.** Casters who own the Shadowmancer Greater
  Invocation *Shadow Magus* summon shadow minions with +4 Reach and d10
  damage (instead of d12), patched onto each summoned token's attack and
  sheet text. The spell's "Reach +1 every 5 levels" scaling is now applied
  automatically as well.
- **Swarming Shadows automation.** When a summoned shadow minion "would
  crit" (its damage die rolls its maximum face — the system suppresses real
  minion crits), a new shadow minion is summoned adjacent to the target,
  with a chat notice. Works for both individual minion attacks and minion
  group-attack cards, inherits combat-end cleanup and Shadow Magus boosts,
  and respects the summon cap (whispers when the swarm is at its limit).
- **Shadowmancer casting rules (Pilfered Power).**
  - The max castable spell tier now follows the Shadowmancer's own
    progression (tier 1 at level 2, then levels 5/7/10/13/16/19 for tiers
    2–7) instead of the generic caster table.
  - Tiered spells are automatically cast at the highest unlocked tier —
    the upcast dialog is answered and skipped.
  - Every tiered cast costs exactly 1 mana (one use of Pilfered Power),
    regardless of tier.
  - Overdraft: casting with 0 uses remaining still works — the patron
    "takes notice", dealing half the caster's max HP with a chat card.

### Notes

- Holding Alt to skip dialogs bypasses the automatic upcast (the cast goes
  off at base tier); the flat cost and overdraft still apply.
- On a multi-target minion group attack, all Swarming Shadows spawns are
  placed adjacent to the first target (the group card does not record
  per-minion targets).

## [0.3.0] - 2026-07-14

### Added

- **Companions compendium** — new Actor pack with the first two summonable
  companions: **Shadow Minion** and **Lifebinding Spirit**, each with a custom
  circular token (transparent, school-colored ring: shadow violet / radiant
  gold).
- **Summon automation.** Casting **Summon Shadow** or **Summon Lifebinding
  Spirit** now imports the companion (once) and places its token next to the
  caster automatically.
  - *Summon Shadow*: combat-only, capped at min(INT, level) minions, and all
    summoned shadows vanish when combat ends.
  - *Summon Lifebinding Spirit*: unique (one spirit at a time); recasting
    dismisses it **without spending mana**; the spirit tracks ability charges
    equal to the mana spent and dismisses itself when they run out or on a
    Safe Rest. Upcasting steps the Attack/Cure die (d6→d8→d10→d12) and the
    caster's WIL is baked into both formulas at summon time.
- **Empowered Companion (Sacred Grace) support** — when owned, the spirit
  gains +1 effective mana (one extra charge and die step), its die cap rises
  to d20, and the spell's upcast slider is no longer limited by your unlocked
  spell tier (real mana still applies).
- **School-gated spirit commands** — the Lifebinding Spirit automatically
  gains the seven bonus commands from the Codex (Courage, Twist Fate, Wild
  Bloom, Cloaked, Reap, Share Vitality, Misfortune) for exactly the spell
  schools the Shepherd knows at summon time; each consumes an ability charge.
- **Vicious Mockery** — new wind-school spell with icon.

### Fixed

- **Duplicate death-school grant at Shepherd creation** — the death school's
  spells could be granted twice when creating a Shepherd; grants are now
  deduplicated and already-affected characters are repaired automatically the
  next time their sheet is opened.
- Shadow Minion attacks no longer claim they can crit (minions do not crit).

## [0.2.1] - 2026-07-09

### Fixed

- **Redrawn drifted icons** — regenerated 275 icons (142 spells and 133
  subclass features) whose v0.2.0 art had drifted off-theme, most often into an
  unrelated weapon or object. Abstract spell effects now render as their actual
  effect (or a clean school-colored arcane sigil for concept spells with no
  physical form), and each spell still shares its school's accent color. No
  mechanics changed — art only.

## [0.2.0] - 2026-07-08

### Added

- **Core-class subclasses** — all 32 Blue's Codex subclasses for the ten core
  classes (Berserker, The Cheat, Commander, Hunter, Mage, Oathsworn,
  Shadowmancer, Shepherd, Songweaver, Stormshifter, and Zephyr), each with its
  level 3/7/11/15 features and themed ability pools. (The Engineer and Specter
  hero classes are still to come.)
- **Subclass spell-school swaps** — subclasses that change a caster's spell
  schools (Invoker of Ether/Elements, the Luminaries, the Circles, the Heralds)
  now work: taking one asks you to choose your schools, then updates your
  spellbook to match as you level. Re-open the choice any time with
  `game.modules.get('blue-codex-package').api.chooseSpellSchools()`.
- **Themed subclass pools as choices** — each subclass's ability pool (Savage
  Arsenal, Chimeric Boons, Sacred Decrees, Invocations, etc.) is a set of
  pickable features, offered as a "choose one" at the right levels showing only
  your own subclass's options.
- **Zephyr Air & Water Forms** — all 32 forms are gained automatically at the
  level matching their rank as you level a Zephyr.
- **Functional spell upcasting** — upcasting now applies the higher-level effect
  (extra damage, targets, range, area, duration, save DC, and more) instead of
  doing nothing; "either/or" upcasts let you pick in the dialog. Effects the
  system can't model are still spelled out in the upcast text.
- **Rollable subclass features** — subclass features and Zephyr forms that deal
  damage, heal, or grant temporary HP now roll dice with an Apply Damage button,
  and attack forms crit and can miss where appropriate. Passive features stay
  descriptive.
- **Spell crit/miss corrected to the rules** — only single-target attack spells
  crit and can miss; area spells no longer crit unless their own text says so.
  Every crit-capable spell now shows the CRIT/MISS banner on its chat card.
- **Custom icons** — a dark-fantasy icon for all 215 spells and all 341 subclass
  features, replacing the placeholder art. Every spell in a school shares one
  accent color (fire orange, curse green, radiant gold, …) so a school reads at
  a glance.
- **Spell-school filters** — the Spells tab now has a filter tab and per-spell
  marker for the Codex's extra schools (earth, water, illusion, domination,
  inspiration, protection, divination, nature, shadow, death, blood, curse), in
  the same style as the built-in schools.
- **Compendium organization** — class-feature folders mirror the core subclasses
  (fixed features, with the ability pools in a nested sub-folder), and every
  entry shows its level(s) and sorts by level.

### Fixed

- **Subclass pool picks no longer double** — a subclass's pool options now appear
  alongside the base class's in the level-up window as one combined "Choose N",
  instead of forcing a second pick afterward (e.g. a Stormshifter chooses 2
  Chimeric Boons, not 4).
- **Level-up preview shows the right spells for school-swapping subclasses** — the
  "Granted Spells" list no longer previews the base-class schools you're about to
  replace; it shows the spells you actually gain (Book of Ether for an Invoker of
  Ether, Earth for a Circle of Earth, …) under the correct headers.

## [0.1.0] - 2026-07-07

### Added

- **Spells compendium** — all 215 spells from Blue's Codex, organized into
  Book of Elements (fire, ice, earth, lightning, water, wind), Book of Ether
  (illusion, domination, inspiration), Book of Radiance (radiant, protection,
  divination, nature), Book of Ruin (shadow, death, blood, curse), and the
  Utility and Secret Spells chapters. Each spell carries its full activation
  roll tree (attacks, saving throws, healing, conditions), tier,
  range/reach/template, and upcast / high-level scaling.
- **Blue's Codex as the default magic system** — the `replaceOfficialSpells`
  world setting (on by default) makes leveling spellcasters receive the Codex
  version of each spell instead of the official Nimble one, for every school
  the Codex re-authors. Schools it does not cover (e.g. necrotic) keep the
  official spells, so no caster is ever left without spells.
- **Compendium quality-of-life** — the Blue Codex Spells compendium shows each
  spell's tier as a badge in the list and sorts spells by tier within each
  school folder, so you can tell a spell's tier at a glance without opening it.
- Repository scaffold: module manifest, compendium build pipeline
  (`pack-sources/` → LevelDB `packs/`), release tooling, GitHub Actions release
  workflow, and a runtime entry point (`scripts/main.mjs`).

### Notes

- The Classes, Subclasses, Class Features, Items, Companions, Monsters,
  Ancestries, and Backgrounds compendia ship empty in this release and will be
  populated in future versions.
- Spell icons currently use Foundry core placeholder art pending custom icon
  generation.
