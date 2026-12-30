# Roadmap de Co-Evolução (48 Iterações) — Kairos Engine + Pathless Heaven

> **Princípios:**
> 1. **Co-evolução estrita:** nenhuma peça da `kairos` nasce sem consumidor real no `pathless-heaven`.
> 2. **Zero plugins padrão na engine (+ Plugin Market aberto):** a `kairos` entrega apenas o núcleo puro + o contrato `Plugin.make`; cada jogo constrói seus próprios plugins, e plugins maduros/genéricos podem ser publicados de forma independente no Plugin Market.
> 3. **Iterações pequenas e controladas:** 1 objetivo claro, 1 prova de aceite binária, revisão adversarial (`grok-4.7` ↔ `gemini-helium`), zero bloat, commit verde na `main`.
> 4. **Começa pelo Sistema Livre Sem Classe (`I01`–`I07`):** **3 Paths iniciais** (`Soul Path`, `Killing Path`, `Artifice Path`) + **Sistema de Armas** (tudo via `ActionPatch`, 100% misturável).
> 5. **100% Solo primeiro; Online / Co-op / MMO fica estritamente por último (`I41`–`I48`).**
> 6. **Blood WASM entra só quando a escala pedir (`I32`)** — antes disso, `KernelPorts` em TypeScript puro SoA.
> 7. **Assets 3D 100% novos via Meshy:** nenhum modelo `.glb` antigo do `seita-viva` entra no novo `pathless-heaven`; tudo 3D será gerado/baixado novo no Meshy (sempre com teto de créditos aprovado pelo dono antes de gastar).

---

## Ato 1 — Sistema Livre Sem Classe & Raide Headless (`I00`–`I07`)

| # | Versão | Kairos Engine (`kairos`) | Pathless Heaven (`pathless-heaven`) | Prova de Aceite |
|---|---|---|---|---|
| **I00 ✅** | `0.1.0` | `protocol/*` + `sim/*` (7 primitivas) + `testing/*` + `@kairos/oxlint` | Arena 4v1 headless (`combat.ts`, `arena.ts`) | 360 ticks em `18,7 ms`, `tsrs`/`oxlint`/testes verdes |
| **I01** | `0.1.1` | Contato confirmado único (`ContactConfirmed` com `{ source, target, point, normal, targets }`) no `CueBinding` — corpo e peça leve no mesmo motor | Alvos comuns e Husks (peças leves) disparando o mesmo evento de contato | 1 único query de contato cobre lutadores e Husks; 0 colisão duplicada |
| **I02** | `0.1.2` | `ActionPatch` estrutural completo em fases (`0: Arma` → `10: Entrega/Proxy` → `20: Volume/Contagem` → `30: Hooks de Contato` → `40: Tags/Stats`, compilado no loadout) | 5 famílias de peças (*Gesto + Forma + Matéria + Regra + Preço*) + **Sistema de Armas** (cada arma aplica `ActionPatch` de geometria, passiva de empunhadura e slots de peças) | Mesma técnica muda alcance/forma/efeito ao trocar Foice ↔ Lança ↔ Lâminas Duplas ↔ Martelo sem 1 `if` |
| **I03** | `0.1.3` | Grafo de desbloqueio/encaixe (`effect/Graph`) injetando `StatModifier`, `Tag` ou `ActionPatch` + prévia explicável (`StatGraph.explain`) | Árvore dinâmica de nós/meridianos dos **3 Paths (`Soul`, `Killing`, `Artifice`)** + prévia antes de equipar | Trocar 1 nó altera regra/conversão e `explain()` lista cada fonte |
| **I04** | `0.1.4` | Troca de 2 conjuntos de arma (`carryKeys` no `SequenceGraph` trocando o conjunto de `ActionPatch`es ativos no meio do combo) | **4 Builds-Prova sem classe hardcoded:** (1) *Soul Reaper* (`Soul` + Foice), (2) *Ceifador de Sangue* (`Killing` + Lâminas Duplas/Lança — bleed/parry/execute), (3) *Artífice* (`Artifice` + Jian/Leque — autômato/torreta/armadilha), (4) **Híbrido** misturando os 3 Paths + troca de 2 armas | 4 builds distintas 100% em dados rodando na mesma arena com 0 código de classe |
| **I05** | `0.1.5` | `Intent` com `aimPoint` + verbo contextual (`use`) decidido na sala + spawn declarativo de cena com relações (`Owner → Servant`) | Margem + Portão (4 necromantes + 8 mortos já vinculados) montados em 1 chamada | Zero `save()/close()/40 steps`; tecla `G` resolvida 100% na sala |
| **I06** | `0.1.6` | Separação de corpos sem furo de aliado + reserva de slots em anel ao redor do alvo | 4 jogadores + 8 mortos + Husks sem empilhar no mesmo ponto | Teste prova distância mínima mantida entre aliados/servos/Husks ao redor do chefe |
| **I07** | `0.1.7` | Bloco de encontro com **HP-gate** (*nunca abaixo do marco não iniciado*) + retry lembrando fase + `.kcrash` | **Luta completa do *The Pale Shepherd* headless** (7 marcos, Morto Enganchado/`glint`, 4 Lanternas, *Two Processions*) | Luta de 10 min simulada em `< 200 ms`, `ScheduleShuffle` + `.kcrash` replay verdes |

---

## Ato 2 — 3D WebGPU/TSL Jogável Local (`I08`–`I15`)

| # | Versão | Kairos Engine (`kairos/client`) | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I08** | `0.2.0` | **1 único `WebGPURenderer` + `RenderPipeline`** + `CameraOrigin` (Floating-Origin) + Reversed-Z + fallback WebGL2 logado + `device.lost` | Janela 3D desenhando a arena ao vivo sobre a simulação da `I07` | 60 fps local sem tela preta em perda de contexto |
| **I09** | `0.2.1` | 4 Uber-Shaders TSL + Warmup Scene + `FreeListPool` + `BundleGroup` (chão/arena) + `InstancedMesh` | Arena do cemitério + corpos desenhados em pools fixos | 0 `new Mesh`/`.dispose()` em combate; 0 shader stall pós-warmup |
| **I10** | `0.2.2` | `ActorVisualPool` único, `Socket`s hierárquicos (`hand_r`, `weapon.tip`, `weapon.trail_a..b`), `BodyZoneMask` (`u32`) + render-target de retratos | Escolha de boneco (Ceifadora/Ceifador), retratos e luta no **mesmo** renderer | Zero demora na escolha, zero clipping de roupa, zero `dolls.ts` duplicado |
| **I11** | `0.2.3` | `TelegraphOverlay` SDF 1:1 de `SpatialVolume` + `WorldOverlayPool` GPU (barras/números zero DOM) + `SemanticPaletteUBO` | Avisos vermelhos 1:1 com hitboxes + barras de vida/postura/almas na GPU | IoU 1:1 hitbox↔telegraph; vermelho exclusivo de perigo |
| **I12** | `0.2.4` | `CameraLayerStack` (`CameraPose !== InputBasis` com latch) + `InputContextStack` (`PhysicalCode`, `IME Guard`, Cursor Confine, Hover Outline) | Controles estilo Lost Ark completos (esquerdo anda, direito ataca, QWER ASDF V, G, Espaço) | Rebind funcionando; câmera girando não joga boneco fora da direção |
| **I13** | `0.2.5` | **`FxClock`** (hitstop visual 90 ms) + **luz ligada a recurso** + `WaterField` TSL (água rasa + Ripples Compute) + `CSMShadowNode` | Água rasa do Pastor reagindo aos passos + Fase 3 (*Unlit Lantern*) com 4 luzes jade + lanterna do chefe sincronizada | Chefe nunca apaga na entrada da Fase 3; hitstop não trava relógio da sala |
| **I14** | `0.2.6` | `AudioGraph` (32 vozes + `SoundCue` + ducking + listener híbrido) + `SurfaceContactRouter` + `DecalPool` (1 draw call) | Passos/respingos na água, golpes, clarão do gancho e música adaptativa por fase | Teto de 32 vozes respeitado; 0 vazamento de timer/nós WebAudio |
| **I15** | `0.2.7` | `HudBridge` (`effect/ui` ≤20 widgets 15 Hz + `Mount.make`) + `TransitionGate` + `LocaleRuntime` (`TextRef`) | **Demo 3D solo completa + tela de montar peças/build** (Escolha → Montar Build → Margem → Portão → Pastor → Cartão) | Trocar peça muda ação e telegraph ao vivo; supera a demo antiga em fluidez e leitura |

---

## Ato 3 — Vídeo-IA → Folha de Quadros KTX2 + VFX em Camadas (`I16`–`I19`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I16** | `0.3.0` | CLI offline `kairos flipbook bake <video>` (100% CPU/AMD: fundo preto → descontaminação alpha → crop justo → KTX2 + `lumaCurve` + `impactFrame`) | Primeira folha de quadros assada a partir de vídeo isolado em fundo preto | `.ktx2` + `.flipbook.json` gerados sem halo preto em fundo claro nem escuro |
| **I17** | `0.3.1` | `FlipbookLayer` TSL (`on_event`) + `LightFlash(lumaCurve)` + `Ribbon(on_window, corta no cancel)` + `AgeSparks(FxClock)` + `FloorMark` + `ImpactFrame` | 1ª skill completa em camadas parametrizáveis (`tint`, `scale`, `durationScale`) | Cancelar corta ribbon na hora; estouro só dispara no acerto confirmado; luz pisca no brilho |
| **I18** | `0.3.2` | `GPUTimer` r188 (ADT seguro) + Draw-Call Ledger + cena de preview **4× simultâneos** | 4 Soul Reapers soltando a skill ao mesmo tempo na câmera de raide | Tempo real do passe transparente visível em ms; captura lado a lado com vídeo-alvo |
| **I19** | `0.3.3` | Flag opcional `--motion-vec` (se slow-mo pedir) + UI juice em 1 canvas overlay `Mount.make` | **Todas as 9 skills do Soul Reaper + peças de técnica + golpes do Pastor** com visual dos vídeos de IA | Passe transparente dentro do orçamento com 4× lançando juntos |

---

## Ato 4 — Animação, Cutscenes, MCP, Studio v1 & Asset Gate (`I20`–`I25`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I20** | `0.4.0` | `AnimLayerStack` (`startup/active/recovery`, reação aditiva, sem idle entre golpes, Foot-Lock + 2-Bone IK c/ limites/polo, Retarget FK+RootScale, Cloth `1/120 s` graduado) | Soul Reaper e Pastor com animação real sem pé escorregando e mantos/cabelos estáveis | Zero pé deslizando em rampa; pano sem chicoteamento |
| **I21** | `0.4.1` | Facial Driver (24 morphs TSL + `IdleLifeLayer` blink/respiração + Lip-Sync) + `SequencePlayer` (cutscenes multi-cut/splines/DoF/legendas) | **Cinemática da V (*Last Procession*)** + entrada e transições de fase do Pastor | Seek determinístico; blend suave de volta ao controle |
| **I22** | `0.4.2` | `McpServer` SEP-2640 (**14 tools fechadas** incl. `studio_edit`/`studio_history`/`world_explain` causal/`fork_patch`/`scene_capture` `locked_4views`/`holdout` + IoU RGBA) + CLI `kairos` (`bindCliTool` zero `as`) | Inspeção, captura e diagnóstico causal ao vivo da raide por agentes | `McpTest` verde com `tools.length === 14` e token budget ≤4.5k |
| **I23** | `0.4.3` | **Studio v1:** Workspaces **W1** (Sockets/Wardrobe), **W2** (Timeline + Sequencer PiP), **W6** (Live Inspector/StatDAG/Rewind) — `preview` RAM vs `commit` `JsonPatch` Git | Ajuste visual de sockets da foice, janelas de golpe e cutscene da V com `Ctrl+Z` unificado Humano↔Agente | 0 KB de Studio no bundle de produção |
| **I24** | `0.4.4` | `kairos assets optimize` + Asset Gate (`chr_*_base.glb` ≠ `anim_*.glb`, `RESET`, ≤4 ossos/vértice, 30–70k tris, Meshopt+KTX2, Auto-LOD `LOD.transition`, allowlist licenças) + `PerfGate` (prova tripla WebGPU AMD) | Todos os `.glb` da raide passando no Asset Gate + baseline no `PerfGate` | 0 regressão visual (`<0.1%`), 0 regressão `stateHash`, VRAM cortada ≥75% |
| **I25** | `0.4.5` | **6 Core Skills** (`kairos-*`) + Auto-Skills SEP-2640 + `tools/skills-verify` (`skills-drift.test.ts` com `ts-invalid scope=... expect=...`) | Agente autônomo cria 1 nova peça de técnica + VFX + valida tudo usando só Skills + MCP | `skills-drift.test.ts` verde no CI |

---

## Ato 5 — Profundidade de Combate, Corpo Kenshi, Vermes Gu & Raides #2–#3 (`I26`–`I29`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I26** | `0.5.0` | KCC 3D vertical (`SurfaceConstraint` + `MediumVolume`/`minSkimSpeed`) + `CameraLayerStack` 3ª pessoa/lock-on + `SequenceGraph` `carryKeys` | **7 tipos de arma** + troca de 2 conjuntos no meio do combo + telhados, escalada e *qinggong* sobre a água | Troca de arma preserva combo; andar sobre a água funciona por dado puro |
| **I27** | `0.5.1` | `anatomy` (sub-partes com integridade/sangue/penalidades/próteses) + `SyncLink` (`ExclusiveLease` + `SpatialFrame`) | **Corpo Kenshi (6 membros):** mancar, largar arma, desmaio, cicatriz com história, amputação, próteses (osso/jade/verme) e **carregar aliado nas costas** | Carregar caído + prótese substituindo membro rodando 100% determinístico |
| **I28** | `0.5.2` | `inventory` (containers, `WeightedRoller`, itens procedurais com afixos) | **45 Vermes Gu** encaixáveis no sistema de peças + fusão (até 3 dons) + fome + mochila/equipamento | Vermes alteram ações via `ActionPatch` e passam fome no `WakeHeap` |
| **I29** | `0.5.3` | IA composicional **StateTree + Utility + `HumanizerProfile`** + `HeightfieldPatch` + `DestructibleCell` | **Raide #2 (*A Guarnição*)** e **Raide #3 (*A Botica*)** + chefes com aprendizado (`patternFreq`) | 3 raides distintas jogáveis com arena destrutível e IA que aprende |

---

## Ato 6 — Mundo Vivo, Barcos, *Forja Que Anda*, Química & Total War (`I30`–`I35`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I30** | `0.6.0` | `SpatialFrame` móvel em escala + `vehicles` (casco, vela, corredeira, estações `ExclusiveLease`) | **Raide #4 (*A Forja Que Anda*)** + **Barcos em rios/corredeiras/mar** com combate no convés | Pular e lutar em cima do barco/máquina móvel sem deslizar nem perder momento |
| **I31** | `0.6.1` | `environment` (`SpatialField` 16×16 por `(frameId, cx, cy, phaseKey)` + `ReactionKernel` 6×) + Foliage/Grama GPU (`bend + burn`) | Reações elementais 6× em combate + **fogo navegando com o barco** + vento espalhando fogo + chuva apagando fogo | Fogo no convés acompanha o barco; grama amassa e queima pelo `SpatialField` |
| **I32** | `0.6.2` | **Blood WASM SIMD128** (`KernelPorts` + `createBloodSupervisor`: SpatialHash, ORCA/Flow, `SpatialField`, Cloth) + **VAT próprio** (`drawIndexedIndirect`) | 400 corpos animados em 1 draw call com `0 B/tick` de alocação | `PerfGate` prova ganho real + `stateHash` idêntico ao fallback TS |
| **I33** | `0.6.3` | `crowd-tactics` (linha arrastada em `SpatialFrame` virtual, flanco, fuga contagiosa) + `IntentScheduler.possess` (<16 ms) | **Batalhas Total War (120–400 corpos):** troca General↔Soldado `< 0,4 s`, ânimo com top-3 razões (`StatGraph.explain`), ordem viajando no tambor | 300+ corpos a 60 fps; chuva abafando tambor reduz alcance da ordem |
| **I34** | `0.6.4` | `social` (`SignalAndFact`: `FactTable` internada + ring-buffer 16 slots SoA, boca-a-boca, testemunha, facções) | **Terras do Vau:** 16 lugares, 12 facções com sucessão, 20 pessoas com nome/rotina/memória, crime→boato→caçada, **mundo aprende seus golpes**, caravanas e falta real de arroz | História emergente completa acontecendo sem script fixo |
| **I35** | `0.6.5` | `SimLOD` 0/1/2 (`WakeHeap`) + Streaming ≤2 ms/frame + `Spline3D` + `cartography` (Minimap/Mapa-Múndi/Fog) + `narrative` (diálogos) + Photo/`FrameRecorder` + Studio W3/W4 | Mundo inteiro andando fora da câmera (caravanas se interceptando em `SimLOD 1`), diálogos, mapa-múndi e gravador de trailer 4K | Caravana fora da câmera materializa em 3D sem divergência |

---

## Ato 7 — Seita estilo Rust, Automação, Ofícios BDO, Cultivo & Steam Solo (`I36`–`I40`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I36** | `0.7.0` | `topology.SupportSolver` (CSR em Blood WASM, colapso escalonado) + snap por `Socket` | **Seita & Defesa estilo Rust:** construção de muros/portões/torres/salões, manutenção e cerco com derrubada estrutural | Colapso de 400 peças sem travar frame |
| **I37** | `0.7.1` | `topology.FlowSolver` cíclico + `workforce` (`WorkOrder`, rotinas, catch-up analítico O(k)) | **Automação Tech-Modpack:** irrigação, engenhos, lavoura, pomar e discípulos/autômatos | 8 h de seita offline resolvidas em `< 5 ms` batendo com simulação contínua |
| **I38** | `0.7.2` | `CraftPlay` (`Rhythm`, `Balance`, `StrokeField` com replay determinístico de ~200 B) | **Ofícios BDO:** forja tátil (têmpera via `ReactionKernel`), pesca, alquimia, tecelagem, culinária, adega, pintura, música e caligrafia | Todos os ofícios sobre os mesmos 3 avaliadores, 0 mini-engine duplicada |
| **I39** | `0.7.3` | `turn-bubble` (transe/pausa tática local) + `progression` avançado | **Cultivo completo:** 6 Reinos, Mar de Qi + Qi Preso, veias da terra, Tribulação visível no mapa, 24 Verdades + Transe, 109 Meridianos e Sangues | Fluxo mortal → 6º reino jogável de ponta a ponta |
| **I40** | `0.8.0` | Lightmaps/Probes/`indoorMask` + `SaveStore` versionado (migração encadeada) + `SettingsStore` + Studio W5 + **`SteamElectronShellLayer`** + `QualityGovernor` DRS + Ultrawide `Hor+` | **Lançamento Solo Completo na Steam** (Windows + Linux/Steam Deck + macOS) com saves versionados e Steam Cloud | Build Steam rodando WebGPU idêntico em Win e Steam Deck; migração de save sem wipe |

---

## Ato 8 — Online, Co-op & MMO Zero Lock-in (Por Último! `I41`–`I48`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I41** | `0.9.0` | `Room` multi-assento (backpressure, timeout de tecla) + `WorkerTransport` (`Transferable`/`SharedMemory`) + `DeltaCodec` SoA + `NetSim` | Simulação 2–4 jogadores testada em memória (zero `JSON.stringify` a 60 Hz) | `NetSim` (120 ms RTT + 5% loss) verde em `< 5 ms` |
| **I42** | `0.9.1` | `RewindLog` lag-compensation + **`BlindRelayDO` hibernável** (`gatherMs` — decisão 654) + skip votado de cutscene em rede | **Co-op 2–4 jogadores** no plano grátis + parry 100 ms justo sob latência | 2–4 clientes jogando a raide completa com convergência 100% de `StateHash` |
| **I43** | `0.9.2` | Servidor autoritativo dedicado (`effect/cluster` / Rivet / DO) + `InterestManager` (multi-âncora + `byteBudget` + Network Fog-of-War) | Salas de raide e zonas abertas rodando autoritativamente no servidor (1 troca de `Layer`) | 0 maphack (entidade fora de visão não vai no fio); 0 troca de código de regra |
| **I44** | `0.9.3` | Cold Path `@alchemy.run/domain` (`Domain.Platform` direto, `FencedLease`) + script **Node-only** `@alchemy.run/domain/Prove` (Z3) | Inventário durável, Trade P2P e Lockouts de raide | Z3 prova conservação exata de itens/moeda (0 dupes) |
| **I45** | `0.9.4` | Padrão `OrderBook` + `Listing` (2PC em 2 instâncias) + `Mailbox` Policy/Saga + `Projection` | **Leilão regional** + **Pedra dos Nomes** (ranking sazonal) | 2PC sem contenção global; provas Z3 verdes |
| **I46** | `0.9.5` | `LineageVault` (2PC + Z3) + `SocialService` (Presença/Chat DO Hibernation, Party, Matchmaker) | **Lifespan, Morte, Regressão, Alts, Herança Roubável** e **Banco/Território de Seita** | Transferência/roubo de herança provado anti-dupe em Z3 |
| **I47** | `0.9.6` | `WorldPartition` (`RealmGraph`, `TileGraph`, Halo 50–100 m, `HandoffGate` ±5 m) + TiDi (`SimClock`) | **Mundo aberto MMO seamless** + **3 modos de PvP** + **Invasão/Cerco de Seita** (100–300+ players) | Handoff de zona com crash simulado sem perda nem dupe |
| **I48** | `1.0.0` | `SignedContentManifest` Ed25519 (Hot-Patch R2/CDN) + Kill-Switches + Telemetria zero-PII + Anti-Cheat (`Anomaly Accumulator` + replay R2) + Moderação + Mobile Capacitor (opcional) | **Pathless Heaven MMO `v1.0` na Steam + Web** | Release pública `kairos@1.0.0` (MIT) + MMO em produção sem vendor lock-in |
