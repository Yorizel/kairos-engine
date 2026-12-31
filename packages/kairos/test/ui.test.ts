import { describe, expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { Component, UiAtom, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { makeInputRouter } from "kairos/client/input";
import { SendIntent, sendIntentLayer } from "kairos/client/ui";
import { controllerId } from "kairos/protocol/ids";
import { defineAction } from "kairos/sim/actions";
import { denseSlot } from "kairos/sim/columns";
import { Plugin } from "kairos/sim/plugin";
import { makeWorld } from "kairos/sim/world";

const HudViewSchema = Schema.Struct({
  active: Schema.String,
  lockTicks: Schema.Finite,
});

const HudMsg = UiSchema.TaggedEnum({
  Cast: { actionId: Schema.String },
});

describe("kairos/client/ui (100% headless effect/ui <-> ECS World bridge, ZERO Chrome/Playwright/DOM)", () => {
  test("clicks an effect/ui button -> SendIntent -> InputRouter -> World executes action & tags.ticksLeft updates HUD", async () => {
    expect(typeof document).toBe("undefined");

    const burst = defineAction({
      id: "burst",
      duration: 4,
      gate: { none: ["locked"] },
      effects: [{ op: "tag", target: "source", tag: "locked", ticks: 6 }],
      windows: [{ key: "w", fromTick: 0, toTick: 2 }],
    });
    const world = makeWorld({
      plugins: [Plugin.make({ id: "ui_poc", tags: ["locked"], actions: [burst] })],
    });
    const player = world.spawn();
    const ctrl = controllerId(1);
    world.possess(ctrl, player);
    const router = makeInputRouter({ controller: ctrl });

    const readHud = () => ({
      active: world.actions.activeAction(player) ?? "",
      lockTicks: world.tags.ticksLeft(player, "locked"),
    });
    const hudAtom = Atom.make(readHud()).pipe(Atom.keepAlive);
    const HudState = UiAtom.share(hudAtom, { name: "HudState", schema: HudViewSchema });

    const Hud = Html.component({
      name: "Hud",
      model: Schema.Null,
      message: HudMsg,
      reads: { hud: HudState },
    }).make({
      init: () => null,
      update: {
        Cast: ($, { actionId }) => $.run(SendIntent.make({ actionId, bufferTicks: 3 })),
      },
      view: (h) =>
        h.div(
          h.span.attr("role", "status").children(`lock:${String(h.reads.hud.lockTicks)}`),
          h.button.attr("aria-pressed", h.reads.hud.active === "burst" ? "true" : "false").on("click", HudMsg.Cast({ actionId: "burst" })).children("Burst"),
        ),
    });

    // 1. Pure HtmlScene verification (no runtime needed)
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(Hud, {});
      scene
        .shared(HudState, { active: "", lockTicks: 0 })
        .expect(HtmlLocator.role("status"))
        .toHaveText("lock:0")
        .click(HtmlLocator.role("button", { name: "Burst" }))
        .expectExact(SendIntent.make({ actionId: "burst", bufferTicks: 3 }))
        .resolve(SendIntent, Component.noop);
    }).pipe(Effect.scoped, Effect.runSync);

    // 2. Full headless HtmlPlay wired to real InputRouter + real World!
    const registry = AtomRegistry.make();
    const liveLayer = Layer.mergeAll(
      Layer.succeed(AtomRegistry.AtomRegistry, registry),
      sendIntentLayer(router, () => world.clock.tick),
    );

    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Hud, {});
      yield* play.expect(HtmlLocator.role("status")).toHaveText("lock:0");

      yield* play.click(HtmlLocator.role("button", { name: "Burst" }));
      router.drain((env) => { world.intents.push(env); });
      world.step(); // tick 0 -> starts burst, adds timed tag "locked" for 6 ticks (expires at tick 6; clock is now 1 -> 5 ticks left!)
      registry.set(hudAtom, readHud());

      expect(world.actions.activeAction(player)).toBe("burst");
      expect(world.tags.ticksLeft(player, "locked")).toBe(5);
      yield* play.expect(HtmlLocator.role("status")).toHaveText("lock:5");

      // Advance 5 more ticks -> at tick 6 the timed tag is due on the next step (ticksLeft === 0)!
      for (let i = 0; i < 5; i += 1) world.step();
      registry.set(hudAtom, readHud());
      expect(world.tags.ticksLeft(player, "locked")).toBe(0);
      yield* play.expect(HtmlLocator.role("status")).toHaveText("lock:0");
    }).pipe(Effect.scoped, Effect.provide(liveLayer.pipe(Layer.provideMerge(TestHost.layer()))), Effect.runPromise);
  });

  test("tags.ticksLeft covers implied parent tags, timed+permanent overlap, and SystemView.tags.ticksLeft", () => {
    const observed = { parentLeft: -1, childLeft: -1 };
    const world = makeWorld({
      plugins: [
        Plugin.make({
          id: "imp_ticks",
          tags: ["parent", "child"],
          tagEdges: [["child", "parent"]],
          systems: [
            {
              id: "read_ticks",
              phase: 1,
              owns: [],
              reads: [],
              ownsEvents: [],
              readsEvents: [],
              run(v): void {
                const e = v.entityAt(denseSlot(0));
                observed.parentLeft = v.tags.ticksLeft(e, "parent");
                observed.childLeft = v.tags.ticksLeft(e, "child");
              },
            },
          ],
        }),
      ],
    });
    const ent = world.spawn();
    void world.addTag(ent, "child", { ticks: 5 });
    expect(world.tags.has(ent, "parent")).toBe(true);
    expect(world.tags.ticksLeft(ent, "child")).toBe(5);
    expect(world.tags.ticksLeft(ent, "parent")).toBe(5);

    // SystemView.tags.ticksLeft sees exact remaining ticks (tick 0 -> 5 ticks left!)
    world.step();
    expect(observed.childLeft).toBe(5);
    expect(observed.parentLeft).toBe(5);
    expect(world.tags.ticksLeft(ent, "parent")).toBe(4);

    // Timed + permanent overlap: reports timed remaining, then 0 when due while `has` stays true
    void world.addTag(ent, "parent");
    expect(world.tags.ticksLeft(ent, "parent")).toBe(4);
    for (let i = 0; i < 4; i += 1) world.step();
    expect(world.tags.ticksLeft(ent, "parent")).toBe(0);
    expect(world.tags.has(ent, "parent")).toBe(true);
  });
});
