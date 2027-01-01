import { describe, expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import {
  SendIntent,
  defineEventCue,
  intersectHorizontalPlane,
  makeFixedLoop,
  makeFxClock,
  makeHudSurface,
  makeInput,
  makePresenter,
  makeResolutionScaler,
  sendIntentLayer,
  type CueContext,
} from "kairos/client";
import { Col, controllerId, defineEvent, definePlugin, makeWorld, simTick, type IntentEnvelope } from "kairos/sim";

describe("kairos/client: makeInput (+ repeat), makePresenter, makeFxClock, makeHudSurface, makeFixedLoop, ResolutionScaler & SendIntent", () => {
  test("makeInput deterministic held-key & gamepad `repeat` fires at afterTicks/everyTicks with bufferTicks:0 & repeat:true, idempotent per tick, resets on clearKeys", () => {
    const input = makeInput({
      controller: controllerId(1),
      discrete: [{ code: "KeyJ", actions: ["step"], bufferTicks: 5, repeat: { afterTicks: 3, everyTicks: 2 } }],
      gamepad: { index: 0, buttons: [{ button: 0, actions: ["pad_step"], repeat: { afterTicks: 2, everyTicks: 2 } }] },
    });

    const fired: IntentEnvelope[] = [];
    const flush = () => { input.drain((e) => { fired.push(e); }); };

    input.setKey("KeyJ", true, simTick(0));
    flush();
    expect(fired.length).toBe(1);
    expect(fired[0]?.bufferTicks).toBe(5);
    expect(fired[0]?.intent.kind === "discrete" && fired[0].intent.repeat).toBeUndefined();

    // Ticks 1 & 2: before afterTicks=3 -> no repeat
    input.sample(simTick(1));
    input.sample(simTick(2));
    flush();
    expect(fired.length).toBe(1);

    // Tick 3: first repeat! Calling sample(3) twice MUST be idempotent (never double-fire on same tick)!
    input.sample(simTick(3));
    input.sample(simTick(3));
    flush();
    expect(fired.length).toBe(2);
    expect(fired[1]?.bufferTicks).toBe(0);
    expect(fired[1]?.intent.kind === "discrete" && fired[1].intent.repeat).toBe(true);

    // Tick 4: quiet; Tick 5: second repeat (everyTicks=2)!
    input.sample(simTick(4));
    input.sample(simTick(5));
    flush();
    expect(fired.length).toBe(3);

    // clearKeys stops further repeats!
    input.clearKeys(simTick(6));
    flush();
    const afterClear = fired.length;
    input.sample(simTick(7));
    input.sample(simTick(8));
    flush();
    expect(fired.length).toBe(afterClear);

    // Gamepad button repeat
    input.pollGamepad(simTick(10), { axes: [0, 0], buttons: [{ pressed: true }] });
    flush();
    const padStart = fired.length;
    input.sample(simTick(11));
    input.sample(simTick(12));
    flush();
    expect(fired.length).toBe(padStart + 1);
    const lastPad = fired[fired.length - 1];
    expect(lastPad?.bufferTicks).toBe(0);
    expect(lastPad?.intent.kind === "discrete" && lastPad.intent.repeat).toBe(true);

    // Release gamepad button, then rewind tick backwards (e.g. after world.restore) -> KeyJ repeat reschedules cleanly!
    input.pollGamepad(simTick(13), { axes: [0, 0], buttons: [{ pressed: false }] });
    flush();
    input.setKey("KeyJ", true, simTick(20));
    flush();
    input.sample(simTick(21));
    flush();
    const beforeRewind = fired.length;
    input.sample(simTick(5)); // tick jumped backwards!
    input.sample(simTick(8)); // 5 + afterTicks(3) -> fires cleanly!
    flush();
    expect(fired.length).toBe(beforeRewind + 1);

    // Invalid repeat throws RangeError!
    expect(() => makeInput({ controller: controllerId(1), discrete: [{ code: "KeyA", actions: ["a"], repeat: { afterTicks: 0, everyTicks: 1 } }] })).toThrow(RangeError);
  });

  test("extensible makePresenter dispatches subsystem .cues + inline custom handlers + origin/focus/source=0 + defineEventCue", () => {
    const Ping = defineEvent("ping", { v: Col.u32 });
    const w = makeWorld({ plugins: [definePlugin({ id: "p", events: [Ping] })] });
    const e1 = w.spawn();
    const e2 = w.spawn();
    const fxClock = makeFxClock();
    const customLog: Array<{ readonly px: number; readonly focused: boolean; readonly src: number; readonly x: number }> = [];
    const evLog: number[] = [];

    const presenter = makePresenter({
      origin: { x: 10, y: 0, z: 20 },
      focusEntity: () => e1,
      sourceYaw: (ent) => (ent === e1 ? 1.25 : undefined),
      handlers: {
        ...fxClock.cues,
        shakeHud: (spec: { readonly px: number }, ctx: CueContext) => {
          customLog.push({ px: spec.px, focused: ctx.focused, src: ctx.source, x: ctx.point.x });
        },
      },
      cues: {
        "fx.a": [
          { kind: "timeScale", on: "global", scale: 0.25, durationSec: 0.1 },
          { kind: "shakeHud", px: 6 },
        ],
      },
      events: [
        defineEventCue({
          event: Ping,
          run: (view, i) => { evLog.push(view.get("v", i)); },
        }),
      ],
    });

    w.cue("fx.a", { source: e1, point: { x: 12, y: 1, z: 20 } });
    w.cue("fx.a", { source: e2, point: { x: 15, y: 0, z: 20 } });
    w.cue("fx.a"); // world-level source = 0!
    w.emit(Ping, { v: 99 });

    expect(presenter.present(w.cues)).toBe(6);
    expect(presenter.presentEvents(w)).toBe(1);
    expect(fxClock.globalScale).toBe(0.25);
    expect(customLog).toEqual([
      { px: 6, focused: true, src: e1, x: 2 },
      { px: 6, focused: false, src: e2, x: 5 },
      { px: 6, focused: false, src: 0, x: -10 },
    ]);
    expect(evLog).toEqual([99]);
  });

  test("makeFixedLoop, makeResolutionScaler, makeHudSurface, intersectHorizontalPlane & effect/ui HtmlPlay SendIntent work headlessly", async () => {
    let steps = 0;
    let renders = 0;
    const loop = makeFixedLoop({ fixedDt: 1 / 60, step: () => { steps += 1; }, render: () => { renders += 1; } });
    loop.tick(1 / 30);
    expect(steps).toBe(2);
    expect(renders).toBe(1);

    const drs = makeResolutionScaler({ windowFrames: 5, warmupFrames: 0, minStepIntervalSec: 0 });
    let dropped: number | undefined;
    for (let i = 0; i < 5; i += 1) dropped = drs.sample(25, i * 0.025);
    expect(dropped).toBe(0.85);

    const fakeCanvas = { width: 0, height: 0, getContext: () => null };
    const hud = makeHudSurface({ canvas: fakeCanvas, width: 800, height: 600, dpr: 2 });
    expect(fakeCanvas.width).toBe(1600);
    expect(fakeCanvas.height).toBe(1200);
    hud.paint((_ctx, view) => { view.region({ id: "btn", x: 10, y: 10, w: 80, h: 30, actionId: "act" }); });
    expect(hud.version).toBe(1);
    hud.resize(400, 300, 1);
    expect(fakeCanvas.width).toBe(400);
    expect(hud.pick(200, 200)).toBeUndefined();
    hud.dispose();

    const hit = intersectHorizontalPlane({ x: 0, y: 10, z: 0 }, { x: 0, y: -1, z: 1 }, 0);
    expect(hit).toEqual({ x: 0, y: 0, z: 10 });

    // Real headless effect/ui HtmlPlay button click -> SendIntent -> makeInput!
    const input = makeInput({ controller: controllerId(1) });
    const Msg = UiSchema.TaggedEnum({ Go: {} });
    const Btn = Html.component({ name: "Btn", model: Schema.Null, message: Msg }).make({
      init: () => null,
      update: { Go: ($) => $.run(SendIntent.make({ actionId: "jump", value: 3 })) },
      view: (h) => h.button.on("click", Msg.Go()).children("Go"),
    });
    const uiLayer = Layer.mergeAll(TestHost.layer(), sendIntentLayer(input, () => simTick(4)));
    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Btn, {});
      yield* play.click(HtmlLocator.role("button", { name: "Go" }));
    }).pipe(Effect.scoped, Effect.provide(uiLayer), Effect.runPromise);

    const out: IntentEnvelope[] = [];
    input.drain((e) => { out.push(e); });
    expect(out.length).toBe(1);
    expect(out[0]?.intent.kind === "discrete" && out[0].intent.value).toBe(3);
  });
});
