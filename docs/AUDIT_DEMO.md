# Auditoria Pós-Demo: Pathless Heaven (`a0a0b8476`) vs. Kairos Engine

> **Alvo auditado:** `/home/yorizel/Documents/seita-viva` no pacote publicado `a0a0b8476` (https://pathless-heaven.minutei.workers.dev) — modo somente leitura.
> **Referência da engine:** `docs/DESIGN.md` + `packages/kairos/src/{protocol,sim}/*` (POC v0.1).
> **Regra deste relatório:** todo item separa explicitamente **Fatos lidos no código** (com arquivo e linha) de **Opinião / Diagnóstico**.

---

## 1. O que a demo fez na mão (e a Kairos Engine deveria oferecer pronto)

### Fatos lidos no código
1. **Sala no Web Worker + Relay mudo por Durable Object (plano grátis Cloudflare):**
   - `seita/demo/worker.ts:1-36`: roda a sala inteira no Web Worker do navegador de quem abre a partida, inclusive o WebSocket de convite (*"a hidden tab does not slow the fight of the two"*, linha 14), em `setInterval(BEAT/2)` com acumulador `owed` limitado a `MOST = 5` passos.
   - `online/party.ts:1-143`: Durable Object hibernável (`acceptWebSocket`), sem simulação alguma — só repassa texto entre `host` e `guest`, usa 1 byte binário (`RELAY.here = 1`, `RELAY.gone = 2`, `seita/demo/wire.ts:10`) para presença, aplica token bucket por conexão (`burst: 150, second: 60`), limite de tamanho (`host: 1 MB`, `guest: 4 KB`) e `alarm()` para fechar sala ociosa após 30 min.
   - `seita/demo/host.ts:9,21-31`: agrupa saídas para o segundo jogador a cada `GATHER = 66 ms` separadas por `\n` para reduzir cobrança por mensagem do relay.
   - `seita/net/room.ts:15-35,146-180`: controle de 4 assentos com backpressure (`BEHIND = 30`, `SILENT_MOST = 10s`, fila de `missed` = 300 eventos), timeout de tecla travada (`QUIET = 1s`), taxa adaptativa em repouso (`AT_REST = 3` → 20 Hz vs 60 Hz) e lag compensation suavizado por EMA (`0.9 / 0.1`) sobre RTT.
2. **Encontro em 7 marcos de vida com trava de HP (*HP-gate*) e retry de fase:**
   - `seita/mechanics/raid/shepherd/begin.ts:14`: `COURSE = [["call", 0.8], ["second", ...], ["hooked", ...], ["rings", ...], ["third", ...], ["lanterns", ...], ["processions", 0.08]]`.
   - `seita/mechanics/raid/shepherd/course.ts:70-72`: impede qualquer golpe de reduzir a vida do chefe abaixo do marco ainda não iniciado (*"Never below what has not begun"*).
   - `seita/mechanics/raid/shepherd/enter.ts:32-36` e `seita/demo/director.ts:135-140`: em derrota, reinicia lembrando a fase (`keep:phase`).
   - `seita/mechanics/raid/peril.ts:30-56`: o aviso vermelho no chão (`Peril`) e a área cobrada usam o mesmo volume com tempo até cair.
   - Clarão/counter: `touch.parry === "flash"` (`seita/mechanics/combat/meet.ts:66-70`) e janela `glint` de 1,5 s a cada 4 s no morto enganchado (`seita/mechanics/raid/shepherd/content.ts:25`, `shades.ts:80-83`).
3. **Efeito disparado no acerto confirmado + Hitstop só na tela:**
   - `seita/mechanics/reaper/marks.ts:91-128`: regra consome `Struck` e emite `SoulLoosed`, `SoulReaped`, `BigBlowBroken`.
   - `seita/view/stage.ts:183-198,204-207,307-310`: estouro visual dispara no evento `struck`; cancelamento limpa o gesto.
   - `seita/view/vfx/hold.ts:1-8`: hitstop de `90 ms` só na pose da tela (`reaper/body.ts:211`, `pastor/yard.ts:272`), sem parar a sala.
   - `seita/view/reaper/procession.ts:12-14,27-28`: marcha visual da skill V (3,4 s) roda localmente na tela sem parar a sala pros outros jogadores (`docs/PLANO.md:14` mantém cinemática da V aberta por esse motivo).
4. **4 jogadores + bots + 8 mortos + iluminação ligada a recurso na Fase 3:**
   - `seita/demo/stage.ts:97-125`: monta a cena com 4 necromantes e 2 mortos cada.
   - `seita/view/pastor/yard.ts:63-64,277-278,396-400`: 4 `PointLight`s jade com intensidade ligada às almas de cada assento + lanterna no peito do chefe + queda da luz global em `LIGHT.porteiro` (`pastor/data.ts:61-64`, `view/stage.ts:282-292`).
5. **Orquestração de cenas da demo:**
   - `seita/demo/director.ts:19-144`: máquina de fases `shore → gate → boss → card`, coleta de métricas (`seconds`, `falls`, `souls`, `tries`), modo `?robo` (`watch`), entrada do 2º jogador (`guest-seat.ts:13-82`).

### Opinião / Diagnóstico
A demo provou que, mesmo para uma única raide de 15 minutos, o jogo teve de construir na mão: **transporte Worker + Relay DO**, **fluxo de encontro com HP-gate e retry**, **spawn declarativo de cena com relações**, **evento de contato confirmado alimentando regra + VFX**, **hitstop/cinemática em relógio visual separado**, **luz vinculada a recurso** e **ocupação de 12+ corpos em campo**. A Kairos Engine deve entregar esses blocos prontos (no núcleo, cliente ou plugins) sem forçar cada jogo a reinventá-los.

---

## 2. Onde a especificação atual da Kairos Engine não aguentaria este jogo

### Fatos lidos no código da Kairos Engine (POC v0.1)
- `docs/DESIGN.md:53-64`: Worker/transporte ficam em v0.2 e cliente WebGPU em v0.3; **não existe** modo *Host-in-Worker + Blind Relay DO*.
- `packages/kairos/src/protocol/cue.ts:7-12`: `CueBinding` só carrega `{ trigger, key, cueId, socket? }` — sem payload de evento (`source`, `target`, `point`, `normal`, `targets[]`).
- `packages/kairos/src/protocol/intent.ts:8-12`: `Intent` só modela `discrete`, `analog` (2 eixos) e `lineDrag` — não modela o quadro real de ARPG isométrico (`moveVec + aimPoint + verb` juntos + ação contextual resolvida pela sala).
- `packages/kairos/src/protocol/snapshot.ts:19-25`: `ReadonlySnapshot` é só vista SoA + hash FNV; não define projeção/diff para múltiplos assentos.
- `packages/kairos/src/sim/actions.ts:8-13`: `ActiveWindow` só cobre `[fromTick, toTick]`; não define o contrato de evento de **contato confirmado** disparando regra + cue juntos.
- `packages/kairos/src/sim/clock.ts:20-22`: `SimClock.timeScale` escala a sala inteira (não resolve hitstop de 90 ms nem cinemática local de 1 jogador sem parar os outros 3).
- `packages/kairos/src/sim/room.ts:17-21`: `Room` só expõe `step`/`snapshot`/`spawn` — sem assentos, backpressure, heartbeat de tecla travada nem relay.

### Opinião / Diagnóstico (8 buracos reais a fechar no Design da Kairos)
1. **Falta o perfil de host `Worker + Blind Relay DO` (v0.2):** a spec só previa *Worker solo* ou *Sala no Servidor*. O padrão da decisão 654 (autoridade no Worker do host + DO hibernável mudo repassando lotes a cada `gatherMs`) é vital para demos grátis e co-op 2–4p sem servidor caro.
2. **`CueBinding` precisa carregar payload de evento:** sem `{ source, target, point, normal, targets }`, o cliente volta a adivinhar alvo (como `driver.castOf` faz hoje).
3. **Volume ferível único (`ContactConfirmed`):** na demo, Husks e Morto Enganchado são `Part` sem `Body`, obrigando dois motores de colisão (`Land` vs `RaidTear` + `looseParts`). Na Kairos, qualquer entidade com `SpatialFrame` + `SpatialVolume` + tags deve passar pelo **mesmo** pipeline de contato confirmado.
4. **`Intent` de ação isométrica + verbo contextual:** precisa aceitar vetor de movimento + ponto de mira no mundo (`aimPoint`) + verbo, e ações contextuais (como `G`) devem sempre ser resolvidas na sala, nunca na main thread.
5. **Relógio de apresentação separado (`FxClock` em `@kairos/client`):** hitstop de 90 ms e câmera/marcha local da V jamais podem tocar em `SimClock.timeScale`.
6. **Binding de luz por recurso/âncora (`@kairos/client`):** Fase 3 (*Unlit Lantern*) precisa de luzes pontuais ligadas declarativamente a um stat/recurso da entidade + curva de transição de atmosfera sincronizada.
7. **Ocupação e anéis de alvo (`plugin-nav` / `plugin-kcc`):** `SpatialFrame` só testa interseção; 4 jogadores + 8 mortos + Husks exigem separação sem exceção de aliado e reserva de slots em anel ao redor do alvo.
8. **Spawn declarativo de cena/prefab + plugin de Encontro:** montar o portão com 4 jogadores + 8 mortos vinculados deve ser 1 chamada declarativa no `World` (sem `save()/close()/40 steps`), e curso de chefe com HP-gate + retry de fase deve ser bloco pronto de `@kairos/plugin-director`.

---

## 3. O que a demo faz mal (defeitos concretos em `a0a0b8476`)

### Fatos lidos no código
1. **Causa raiz do amontoamento no chefe (`docs/PLANO.md:15`):**
   - `seita/mechanics/hand/stride.ts:222`: `if (a.hostile === b.hostile && a.obedient !== b.obedient) continue;` — servos e donos do mesmo lado **não se separam**.
   - `seita/mechanics/servant/act.ts:293-303` e `servant/rules.ts:229-241`: todos os mortos de um dono perseguem o mesmo ponto do alvo.
   - `seita/mechanics/hand/stride.ts:197` e `shepherd/husks.ts:58-65`: Husks não têm `Deed`, ficam fora do `Separate` e convergem no chefe até 1,7 m.
2. **Dois motores de acerto paralelos (e Husk sem impacto visual):**
   - Corpos usam `combat/land.ts:22` → `meet.ts` → `Struck`.
   - Husks/Shades usam `raid/blows.ts:111,135,141-158` (`RaidTear` emitindo `raidPartHit` sem `by`) **e** `reaper/cast.ts:54-64` (`looseParts` duplicando colisão de cone na mão!).
   - `view/stage.ts:185-186`: `stage.land` só dispara estouro/hitstop se o alvo estiver em `sect.enemies` (Husk não está, pois `combat/view.ts:50` exige `Outlaw + Body`).
3. **Causa raiz do chefe apagado no início da Fase 3 (`docs/PLANO.md:15`):**
   - `view/stage.ts:282-292`: reduz luz global imediatamente ao entrar em `porteiro` (`fill: 0.32`, `moon: 0.45`).
   - `view/pastor/yard.ts:230-234,277-278`: a lanterna do peito (`lantern.intensity = form * 38 * seen`) só começa a acender após **4,2 s** da transição de 7 s.
4. **Causa raiz dos bonecos demorando na escolha (`docs/PLANO.md:15`):**
   - `seita/demo/dolls.ts:19-25,31,79`: cria **dois `new THREE.WebGLRenderer()` separados** (além do 3º em `view/stage.ts`) e chama `loadReaperBodies()` 3 vezes (escolha, retratos e luta), chamando `bodies.sweep()` duas vezes e `toDataURL("image/png")` em `dolls.ts:89-91`.
5. **Gambiarra pesada para montar cenas e escolher boneco:**
   - `seita/demo/stage.ts:54-82`: cria um mundo vazio, chama `empty.save()`, fecha o mundo, injeta JSON cru e cria outro `makeWorld({ snapshot })`.
   - `seita/demo/stage.ts:99-125`: para os 4 entrarem no portão com 8 mortos, finge que os 3 bots são jogadores (`order({ type: "take" })`), roda **40 passos** de `raise` e depois devolve os corpos.
   - `seita/demo/stage.ts:22-32`: escolhe boneco masculino/feminino varrendo 80 nomes chineses até `sexOf(name) === doll`.
   - `seita/demo/director.ts:149-150`: congela `room.beat()` inteiro nas fases `gate` e `card` para os companheiros não irem fazer tarefas domésticas.
6. **Tela decidindo regra + vazamento de teclas antigas + DOM imperativo + JSON 60 Hz:**
   - `seita/demo/main.ts:221-225`: tecla **G** procura o cadáver mais próximo na **main thread** (`Math.hypot` sobre o `view`) e envia `{ type: "raise", owner, remains }` — além de conflitar com o `use` em `keys.ts:30` (lanterna / puxar morto).
   - `seita/demo/main.ts:31,214-219`: lista `SHUT` + `stopImmediatePropagation()` em `capture: true` para calar atalhos antigos dentro de `hand.ts`.
   - `seita/demo/main.ts:6,38-60`: UI da demo escrita com DOM imperativo (`el`, `addEventListener`, `replaceChildren`) fora de `effect/ui`.
   - `seita/demo/socket.ts:27`: `Effect.runFork(Effect.ignore(writer.write(text)))` cria uma fiber por mensagem enviada.
   - `seita/net/room.ts:113-126` + `seita/demo/main.ts:77,115`: toda troca Worker ↔ Main e Host ↔ Guest ainda passa por `viewOf → plain() → diff() → JSON.stringify/parse`.
7. **Outros defeitos localizados no código:**
   - Dois pátios carregados (`view/stage.ts:100-106,293-297` e `view/pastor/dressing.ts:82-85`) chamando `loadPastor` duas vezes.
   - `view/reaper/driver.ts:39-52`: VFX adivinha o inimigo mais perto na vista em vez de usar os alvos confirmados pela sala.
   - `view/stage.ts:226-227`: sprite das 5 chamas aparece só para quem joga, não nos outros 3.
   - `view/reaper/fx.ts:411` e `body.ts:221-222`: `last_procession` desenha disco `40×40` que encobre o chefe.
   - `view/audio.ts:84`: `setInterval(beats, 90)` sem `clearInterval` de limpeza.
   - `mechanics/raid/view.ts:58-70`: `RaidSight` ainda trafega campos mortos (`dark`, `split`, `recall`, `hidden`, `fonts`, `loads`).
   - `ui/keys.ts:11,47-48` vs `hand/screen/input.ts:156-159`: comentário de teclas desatualizado; `poc.md:3,55` diverge do código (`finta` não existe, só `lessons`).

### Opinião / Diagnóstico
Os defeitos visuais que o próprio dono já notou em `docs/PLANO.md:15` (mortos amontoados, bonecos demorando na escolha, chefe apagado na Fase 3, efeitos cobrindo o chefe) **não são "falta de polimento"**: cada um tem uma causa estrutural direta acima que a Kairos Engine elimina por construção.

---

## 4. Top 5 Prioridades para a Kairos Engine (Ação Concreta no Roadmap)

1. **Contato confirmado único + `CueBinding` com payload (v0.1 → v0.3):** qualquer volume ferível (corpo ou peça leve) emite o mesmo evento de contato carregando `{ source, target, point, normal, targets }` para regra e VFX/áudio juntos — mata `RaidTear`, `looseParts` e `driver.castOf`.
2. **Host `Worker + Blind Relay DO` + `Intent` isométrico (v0.2):** `Room` com assentos, backpressure, timeout de tecla travada, `gatherMs` p/ relay hibernável barato, e `Intent` levando `move + aimPoint + verb` + ação contextual decidida na sala.
3. **Relógio de apresentação separado (`FxClock`) + Luz ligada a recurso (v0.3):** hitstop visual de 90 ms, marcha/cinemática local sem parar a sala, e 1 único `WebGPURenderer` compartilhado (inclusive para escolha de boneco e retratos!).
4. **Spawn declarativo de cena + Encontro com HP-gate (`plugin-director`):** montar cenas e relações (`Owner → Servant`) direto no `World` sem `save()/close()/40 steps`, e fases de chefe com trava de vida e retry prontas.
5. **Separação sem exceção de aliado + Anéis de ocupação (`plugin-kcc` / `plugin-nav`):** impede os 8 mortos e o rebanho de empilharem no mesmo ponto do chefe.
