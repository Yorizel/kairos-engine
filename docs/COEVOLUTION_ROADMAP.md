# Roadmap v1 — Kairos Engine + Pathless Heaven (Sistema Sem Classe + Atlas Grind estilo PoE 2)

> **Escopo Travado da Primeira Versão (`I00`–`I25`):**
> **APENAS** (1) **Sistema Livre Sem Classe** (arquitetura 100% aberta para N armas e N paths, mas com conteúdo enxuto na v1: **1 Arma principal + 3–4 Paths Puros** com Confluências + 5 famílias de peças + Árvore Dinâmica), (2) **Combate 3D WebGPU tátil** (20 Combat Tricks + **boneco padrãozão + animações free** + VFX Vídeo-IA → KTX2), (3) **Sistema de Itens ARPG/MMO bem trabalhado** (raridades, afixos, slots de peças, aprimoramento/reforja/catalisadores) e (4) **Atlas Grind estilo PoE 2** com variação de nós divertidos (**Horda/salas-portal**, **Guardião 1v1**, **Cubo de salas surpresa**, **Torres** — zero bloat de tarefa diária!), Chaves de Zona (*Waystones*) e Árvore Passiva do Atlas!
> **DEPOIS DA `I25`: PARA!**
> - **v2 (só após aprovar v1):** mais **Armas**, mais **Paths** (só adicionando dados!) e **1ª parte das Quests**.
> - **v3+ (100% estacionado, zero hook especulativo):** Raides longas, Barcos, Química 6×, Total War/Blood WASM, Seita Rust, Ofícios BDO, Co-op e MMO.

> **Regras de Ferro:**
> 1. **Co-evolução estrita:** nenhuma peça da `kairos` nasce sem consumidor real no `pathless-heaven`.
> 2. **Engine = APENAS primitivas puras e 100% agnósticas (+ Plugin Market aberto):** zero plugins padrão na engine; tudo que é específico do jogo (Paths, Armas, Itens, Chaos/Guardião/Cubo, Atlas) mora em plugins do `pathless-heaven`.
> 3. **Só Gemini 4 Neon + Estilo declarativo puro + Zero retrocompatibilidade:** 1 versão nova + tag na engine a cada ciclo (`v0.1.X`), apaga API velha na hora (sem shim/alias), zero helper que só adiciona indireção.
> 4. **Review Anti-Bloat em toda iteração + Auditoria Geral do ZERO a cada 5 iterações (`I05`, `I10`, `I15`, `I20`, `I25`)** expulsando qualquer bloat ou lógica específica de volta para plugins do jogo.
> 5. **Zero frufru visual cedo — boneco padrãozão + animações free primeiro:** nenhum `.glb`/animação antiga do `seita-viva`; na fase de gameplay/armas/Atlas usamos um **boneco humanoide padrãozão limpo + animações free** (sem gastar créditos/tempo em frufru). Animação bala e modelos caprichados só entram depois que a gameplay estiver aprovada na mão pelo dono.

### Escopo Fechado da v1: 1 Arma + 4 Paths Puros (arquitetura aberta para N armas / N paths na v2)
- **Arma principal da v1:** **Espada (`jian`)** — versátil para combos, parry/clash, cortes espirituais e projeções; qualquer outra arma (Foice, Lança, Lâminas Duplas, Martelo, Leque, Manopla) entra na v2 **100% em dados** via `ActionPatch` Fase 0.
- **4 Paths Puros da v1 (6 confluências totalmente distintas na mesma arma):**
  - **`Soul`** (5 chamas espirituais, soltar/colher alma, dano direto na alma)
  - **`Killing`** (parry/clash, pressão contínua, quebra de postura, combos agressivos)
  - **`Conjuring`** (invocações/servos, espadas flutuantes, domínios/portais no chão via `spawn_proxy`)
  - **`Death`** (marca de sentença, apodrecimento, anti-cura, execução no limiar da morte)
- **Itens visíveis no boneco:** todo item equipado (arma, elmo, peitoral, capa/ombreiras, raridade/brilho) **reflete visualmente no boneco em tempo real** via `Socket`s + `BodyZoneMask` (`u32`, zero clipping) + material/tint do item.
- *(Mapa completo dos 3 Pilares para v2+: Aço & Carne [`Weapon`, `Killing`, `Blood`], Além & Yin [`Soul`, `Ghost`, `Death`, `Shadow`], Obra & Campo [`Conjuring`, `Artifice`].)*

---

## Ato 1 — Sistema Sem Classe, Armas & Atlas Grind Headless (`I00`–`I07`)

| # | Versão | Kairos Engine (`kairos`) — só primitivas puras | Pathless Heaven (`pathless-heaven` plugins + dados) | Prova de Aceite |
|---|---|---|---|---|
| **I00 ✅** | `0.1.0` | `protocol/*` + `sim/*` (7 primitivas) + `testing/*` + `@kairos/oxlint` | Arena 4v1 headless | 360 ticks em `18,7 ms`, `tsrs`/`oxlint`/testes verdes |
| **I01 ✅** | `0.1.1` → **`0.1.2`** | Contato confirmado único (`ContactConfirmed` + `CueEmission` com payload) + **Limpeza Anti-Bloat `v0.1.2`** (`ActiveWindow.grantTags`, `Plugin` declarativo, `VolumeShape` + scratch interno, 9 bugfixes, ~1.220L cortadas) | Lutadores + alvos leves no mesmo contato, IA 100% via `IntentEnvelope`, componentes separados | Gate #2 verde *(em execução agora)* |
| **I02** | `0.1.3` | `ActionPatch` estrutural em fases (`0 → 10 → 20 → 30 → 40`, compilado no loadout por entidade — 0 `if` no tick) | **5 famílias de peças** (*Gesto + Forma + Matéria + Regra + Preço*) + **Sistema de Arma (`ActionPatch` Fase 0 + slots)** com **1 arma da v1** (arquitetura aberta p/ N armas via dados) + deduplicação de alvo por janela ativa (#12) | A arma da v1 muda forma/alcance/efeito só trocando peças nos slots sem 1 `if` |
| **I03** | `0.1.4` | Grafo declarativo de nós/encaixes (`effect/Graph`) injetando `StatModifier`/`Tag`/`ActionPatch` + prévia explicável sem mutar o `World` | **Árvore Dinâmica dos 3–4 Paths iniciais da v1** + nós de **Confluência** + prévia `explain()` antes de equipar | Trocar 1 nó altera regra/geometria e `explain()` lista cada fonte real |
| **I04** | `0.1.5` | **Input Buffer curto (`bufferTicks`, limpa na interrupção — #13)** + troca de loadout/postura em combo (`carryKeys` no `SequenceGraph`) | **3–4 Builds-Prova na mesma arma da v1** cruzando os Paths iniciais + Cancel Windows (#15) + Perfect Parry (#19) + proteção contra stun-lock (#10) | Mesma arma joga de 3–4 jeitos completamente diferentes só trocando Path + peças; input buffer limpa no stagger |
| **I05** 🔍 | `0.1.6` | **`Intent` isométrico** (`move + aimPoint + verb` + ação contextual `use`) + spawn declarativo com relações (`Owner → Proxy/Summon`) **+ Auditoria Zero-Base #1** | Invocações, proxies/torretas e armas flutuantes nascendo vinculadas ao dono em 1 chamada | **Auditoria Zero-Base #1 aprovada** (engine 100% agnóstica, 0 bloat) |
| **I06** | `0.1.7` | Separação de corpos sem furo de aliado + reserva de slots em anel ao redor do alvo | **Packs de monstros + Elites com afixos + Mini-Bosses de nó** cercando sem amontoar + Knockback intencional (#9, só em golpe pesado) | Distância mínima garantida entre jogador, invocações e horda; golpe leve não joga inimigo pra fora do combo |
| **I07** | `0.1.8` | `.kcrash` replay determinístico + utilitário de grafo/seed (`RngStream`) | **Sistema de Itens ARPG/MMO + Atlas Grind PoE 2 × Lost Ark Headless:** itens (armas/armaduras/acessórios c/ raridade, afixos, slots, aprimoramento/reforja) + grafo de nós do Atlas com 4 tipos de atividade (**Chaos Dungeon** em salas/portais, **Guardião** 1v1 de mecânica, **Cubo** de salas surpresa/tesouro, **Torre**) + Chaves de Zona | 10 nós variados (Chaos + Guardião + Cubo) + drops/reforja simulados em `< 250 ms`; `ScheduleShuffle` + `.kcrash` verdes |

---

## Ato 2 — 3D WebGPU/TSL Jogável Local (Marco #1 Para o Dono Jogar!) (`I08`–`I15`)

| # | Versão | Kairos Engine (`kairos/client`) — só primitivas puras | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I08** | `0.2.0` | **1 único `WebGPURenderer` + `RenderPipeline`** + `CameraOrigin` (Floating-Origin) + Reversed-Z + fallback WebGL2 logado + `device.lost` | Janela 3D rodando uma zona do Atlas ao vivo sobre a simulação da `I07` | 60 fps local sem tela preta em perda de contexto |
| **I09** | `0.2.1` | 4 Uber-Shaders TSL (com `flashTimer` por instância — #4) + Warmup Scene + `FreeListPool` + `BundleGroup` + `InstancedMesh` | Terreno do nó do Atlas + packs de monstros + projéteis em pools fixos | 0 `new Mesh`/`.dispose()` em combate; 0 shader stall pós-warmup |
| **I10** 🔍 | `0.2.2` | `ActorVisualPool` único, `Socket`s hierárquicos (`hand_r`, `back`, `head`, `chest`, `shoulders`, `weapon.tip`, `weapon.trail_a..b`), `BodyZoneMask` (`u32`) **+ Auditoria Zero-Base #2** | **Boneco padrãozão limpo + animações free + Espada no socket + itens equipados refletindo visualmente no boneco em tempo real** (peças de armadura/manto/arma/cor de raridade com `BodyZoneMask` zero clipping) + silhuetas limpas de mobs/guardião | Equipar/trocar item muda o visual do boneco na hora sem clipping; zero modelo antigo; **Auditoria Zero-Base #2 aprovada** |
| **I11** | `0.2.3` | `TelegraphOverlay` SDF 1:1 de `VolumeShape` + `WorldOverlayPool` GPU (barras + números de dano flutuantes zero DOM) + `SemanticPaletteUBO` | Avisos vermelhos 1:1 distintos por timing (#18) + hitbox justa (#14) + barras e popups de dano/bleed/alma/execução 100% GPU | IoU 1:1 hitbox↔telegraph; vermelho exclusivo de perigo |
| **I12** | `0.2.4` | `CameraLayerStack` (`CameraPose !== InputBasis` + **Directional Camera Kick #7** + **Screen Shake amortecido #6**) + `InputContextStack` (`PhysicalCode`, `IME Guard`) | Controles secos estilo Lost Ark/PoE2 + troca instantânea de 2 conjuntos de arma no combo | Camera kick no vetor do golpe sem entortar mira do mouse; rebind ok |
| **I13** | `0.2.5` | **`FxClock`** (**Hitstop só no atacante+alvo 2–5f #1** + **Finisher Slow Motion raro #20**) + **Impact Flash 1–3f (#4)** + **Squash & Stretch cosmético (#5)** + luzes dinâmicas + `CSMShadowNode` | Combate com peso tátil real em cada arma, flash só no dano confirmado, câmera lenta só em morte de Elite/Boss do nó | Zero deformação de hitbox; HUD/mundo não congelam no hitstop |
| **I14** | `0.2.6` | `AudioGraph` (32 vozes + `SoundCue` em camadas + ducking) + `SurfaceContactRouter` + `DecalPool` (1 draw call) | **Áudio em 3 camadas (#16: Whoosh `on_window` + Contact só no acerto + Low Thud no peso/crítico)** + som de drop/parry + marcas no chão | Nunca toca som de impacto no erro; teto 32 vozes sem leak |
| **I15** 🔍 | `0.2.7` | `HudBridge` (`effect/ui` ≤20 widgets 15 Hz + `Mount.make`) + `TransitionGate` + `SettingsStore` (shake/flash reduzidos) **+ Auditoria Zero-Base #3** | **MARCO JOGÁVEL #1 — Atlas Grind 3D Completo:** Base (montar build, armas, peças, árvore dos 3 Pilares) ↔ Mapa do Atlas PoE 2 (escolher nó, encaixar Chave com afixos, limpar hordas/Elites/Boss, pegar loot no chão) | **O dono joga na mão e valida o *gameplay feel* + Auditoria Zero-Base #3 aprovada!** |

---

## Ato 3 — VFX Vídeo-IA → KTX2 em Camadas (`I16`–`I19`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I16** | `0.3.0` | CLI offline `kairos flipbook bake <video>` (100% CPU/AMD: fundo preto → descontaminação alpha → crop justo → KTX2 + `lumaCurve` + `impactFrame`) | Primeiras folhas de quadros assadas de vídeos em fundo preto | `.ktx2` + `.flipbook.json` sem halo preto em fundo claro nem escuro |
| **I17** | `0.3.1` | `FlipbookLayer` TSL (`on_event`) + `LightFlash(lumaCurve)` + **`Ribbon(on_window, corta no cancel)` (#11)** + **`AgeSparks` no `ContactConfirmed.point` (#8)** + `FloorMark` | 1ª família de golpes em camadas parametrizáveis (`tint`, `scale`, `durationScale`) + **Combo Escalation (#17)** | Cancelar corta ribbon na hora; sparks saem do ponto exato de contato |
| **I18** | `0.3.2` | `GPUTimer` r188 (ADT seguro) + Draw-Call Ledger + preview **4× simultâneos** | 4 habilidades estressadas juntas na câmera de combate | Tempo real do passe transparente em ms; lado a lado com vídeo-alvo |
| **I19** | `0.3.3` | Flag opcional `--motion-vec` + UI juice em 1 canvas overlay `Mount.make` | **VFX completos dos 3–4 Paths da v1 + golpes da arma da v1 + afixos de Elites** | Passe transparente dentro do orçamento durante horda densa no Atlas |

---

## Ato 4 — Animação Fluida, Atlas Profundo, Asset Gate & Fechamento da v1 (`I20`–`I25`)

| # | Versão | Kairos Engine | Pathless Heaven | Prova de Aceite |
|---|---|---|---|---|
| **I20** 🔍 | `0.4.0` | `AnimLayerStack` (**Anticipation #2 / Active / Follow-through #3 sem idle entre golpes**, reação aditiva, Foot-Lock + 2-Bone IK, Retarget FK+RootScale) **+ Auditoria Zero-Base #4** | A arma da v1 + mobs/guardiões com animações fluidas e sem pé escorregando | Zero idle piscando entre combos; **Auditoria Zero-Base #4 aprovada** |
| **I21** | `0.4.1` | IA composicional limpa (no plugin do jogo sobre primitivas do `World`) + variação procedural de layout/arenas de nó | **Profundidade Total do Atlas PoE 2 × Lost Ark & Itens:** Biomas, **Chaos Dungeons** com portais secretos de tesouro/chefe, **Guardiões** com quebra de postura/partes, **Cubos** com salas de sorte/sobrevivência/horda, **Torres** que buffam nós vizinhos, **Árvore Passiva do Atlas** e bancada de **aprimoramento/reforja/re-roll de afixos** | Cada tipo de nó alimenta o ciclo de itens de um jeito único; risco×recompensa viciante |
| **I22** | `0.4.2` | `SaveStore` local versionado (migração simples) | **Persistência da v1:** salva personagem, armas/peças/mochila, nós dos 3 Pilares e progresso inteiro do Mapa do Atlas | Fechar e reabrir o jogo preserva build + Atlas 100% intactos |
| **I23** | `0.4.3` | `kairos assets optimize` + Asset Gate (Meshopt + KTX2 + Auto-LOD + licenças) + `PerfGate` (prova tripla WebGPU em AMD) | Todos os `.glb` e animações do Meshy otimizados + baseline no `PerfGate` | 60–120 fps estável em horda pesada na AMD; VRAM cortada ≥75% |
| **I24** | `0.4.4` | `McpServer` enxuto + ferramentas de inspeção/captura para iterar balanceamento e visual com o dono | **Polimento final de combate & Atlas** (ajuste fino de drop rates, afixos, armas transformáveis, legibilidade de horda, UI de build/Atlas) | Sessões longas jogadas pelo dono sem bugs nem travamentos |
| **I25** 🔍 | `0.5.0` | **Auditoria Zero-Base #5 (FINAL DA v1)** — garantir engine 100% enxuta, agnóstica, zero bloat, zero código morto | **FIM DA PRIMEIRA VERSÃO — Pathless Heaven v1 (Sistema Sem Classe + Atlas Grind PoE 2) entregue e validado na mão pelo dono!** | **PARA AQUI.** Próximos atos só nascem se/quando o dono pedir. |

---

> **v2 (somente após o dono aprovar a v1):** expandir mais **Paths**, mais **Armas**, aprofundar **Sistema de Itens** e iniciar a **1ª parte das Quests**.
> **v3+ (estacionado — NÃO implementar nem preparar hooks especulativos):** Raides longas, Barcos, Química 6×, Blood WASM / Total War 400 corpos, Seita estilo Rust, Ofícios BDO, Cultivo 6 Reinos, Co-op e Online/MMO.
