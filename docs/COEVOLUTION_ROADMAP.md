# Roadmap v1 — Kairos Engine + Pathless Heaven (Sistema Sem Classe + Atlas Grind estilo PoE 2)

> **Escopo Travado da Primeira Versão (`I00`–`I25`):**
> **APENAS** (1) **Sistema Livre Sem Classe** (arquitetura 100% aberta para N armas e N paths, mas com conteúdo enxuto na v1: **1 Arma principal + 3–4 Paths Puros** com Confluências + 5 famílias de peças + Árvore Dinâmica), (2) **Combate 3D WebGPU tátil** (20 Combat Tricks + **boneco padrãozão + animações free** + VFX Vídeo-IA → KTX2), (3) **Sistema de Itens ARPG/MMO bem trabalhado** (raridades, afixos, slots de peças, aprimoramento/reforja/catalisadores) e (4) **Atlas Grind estilo PoE 2** com variação de nós divertidos (**Horda/salas-portal**, **Guardião 1v1**, **Cubo de salas surpresa**, **Torres** — zero bloat de tarefa diária!), Chaves de Zona (*Waystones*) e Árvore Passiva do Atlas!
> **DEPOIS DA `I25`: PARA!**
> - **v2 (só após aprovar v1):** mais **Armas**, mais **Paths** (só adicionando dados!) e **1ª parte das Quests**.
> - **v3+ (100% estacionado, zero hook especulativo):** Raides longas, Barcos, Química 6×, Total War/Blood WASM, Seita Rust, Ofícios BDO, Co-op e MMO.

> **Regras de Ferro:**
> 1. **Co-evolução estrita:** nenhuma peça da `kairos` nasce sem consumidor real no `pathless-heaven`.
> 2. **Engine = APENAS primitivas puras e 100% agnósticas (+ Plugin Market aberto):** zero plugins padrão na engine; tudo que é específico do jogo (Paths, Armas, Itens, Chaos/Guardião/Cubo, Atlas) mora em plugins do `pathless-heaven`.
> 3. **Jogo = 100% `kairos` no runtime/build (`kairos dev` / `kairos build --target web`) + `three` como `peerDependency` direto (zero wrappers de 1 linha na engine!):** o jogo nunca instala `vite` ou cola de bundler por fora — roda tudo por `kairos.config.ts` + **`kairos dev`** + **`kairos build --target web`**; quando precisar criar malhas customizadas, importa `three/webgpu` direto sem wrapper. Desktop nativo **sem Electron** (ex.: renderer nativo `wgpu`/Blood) será desenhado depois!
> 4. **Swarm Neon ↔ Claude Opus 5.6 + Estilo declarativo puro + Zero retrocompatibilidade:** implementação em **Gemini 4 Neon**, revisão adversarial e auditorias zero-base **sempre com Claude Opus 5.6** (`claudeAgent` / `claude-opus-5-6`, `effort: "high"`). 1 versão nova + tag na engine a cada ciclo, apaga API velha na hora (sem shim/alias), zero helper que só adiciona indireção.
> 5. **Review Anti-Bloat em toda iteração + Auditoria Geral do ZERO a cada 5 iterações (`I05`, `I10`, `I15`, `I20`, `I25`)** expulsando qualquer bloat ou lógica específica de volta para plugins do jogo.
> 6. **Zero frufru visual cedo — boneco padrãozão + animações free primeiro:** nenhum `.glb`/animação antiga do `seita-viva`; na fase de gameplay/armas/Atlas usamos um **boneco humanoide padrãozão limpo + animações free** (sem gastar créditos/tempo em frufru). Animação bala e modelos caprichados só entram depois que a gameplay estiver aprovada na mão pelo dono.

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

## Ato 1 — Fundação & Jogo Jogável em 3D WebGPU Cedo (`I00`–`I07`)

> **Ordem puxada a pedido do dono:** o **3D WebGPU jogável no navegador sobe já na `I03` (`v0.2.0`)**, logo após a `I02` (`v0.1.3`). Assim, a Árvore dos 4 Paths (`I04`), Input Buffer/Parry/Invocações (`I05`), Hordas/Elites (`I06`) e Itens + Atlas PoE 2 (`I07`) já entram **direto no jogo rodando em 3D** para o dono jogar a cada release!

| # | Versão | Kairos Engine (`kairos`) — só primitivas puras | Pathless Heaven (`pathless-heaven` plugins + dados) | Prova de Aceite |
|---|---|---|---|---|
| **I00 ✅** | `0.1.0` | `protocol/*` + `sim/*` (7 primitivas) + `testing/*` + `@kairos/oxlint` | Arena 4v1 headless | 360 ticks em `18,7 ms`, `tsrs`/`oxlint`/testes verdes |
| **I01 ✅** | `0.1.1` → `0.1.2` | Contato confirmado único + **Limpeza Anti-Bloat `v0.1.2`** (`ActiveWindow.grantTags`, `Plugin` declarativo, `VolumeShape`, 10 bugfixes, `-784` linhas líquidas) | Lutadores + alvos leves, IA 100% via `IntentEnvelope`, i-frame cue split | `v0.1.2` tagueada; 22/22 engine + 7/7 jogo verdes ✅ |
| **I02** | `0.1.3` | **Lint Máximo** (`@effect/tsgo` + Oxlint tudo `"error"`, `max-lines ≤ 400`) + matar 8 atritos de DX + `ActionPatch` em fases (`0→10→20→30→40`) + deduplicação de alvo por janela (#12) | Lint Máximo + `@kairos/oxlint` + **5 famílias de peças** + **Sistema de Arma (Espada `jian` na v1)** | Mesma técnica muda forma/alcance/efeito só trocando peças sem 1 `if` *(rodando agora)* |
| **I03 🎮** | **`0.2.0`** | **`kairos/client/*` (100% agnóstico de gênero!):** `WebGPURenderer` + `CameraOrigin` + Reversed-Z, `CameraStack` componível (`CameraPose !== InputBasis` + impulsos/molas), `InputRouter` genérico (mapa de eventos/raio → `IntentEnvelope`), `VisualPool` genérico (`Object3D` do jogo + `Socket`s + `VisibilityMask u32` + `cosmeticScale`/`emissivePulse`), `VolumeOverlay` genérico e `FxClock` (pausa/escala visual por `EntityId`) | **JOGO RODANDO EM 3D NO NAVEGADOR (`bun run dev`):** o próprio `pathless-heaven` define sua câmera isométrica, controles ARPG, boneco padrãozão + Espada (`jian`), avisos vermelhos de perigo, hitstop/flash/squash e painel de trocar as 5 peças ao vivo! | **Engine 0% ARPG; dono abre `pathless-heaven` no navegador e joga a 60+ fps trocando peças ao vivo!** |
| **I04** | `0.2.1` | Grafo declarativo de nós/encaixes (`effect/Graph`) + prévia explicável sem mutar o `World` + **Input Buffer curto (`bufferTicks`, limpa no stagger — #13)** + troca de postura/loadout (`carryKeys`) | **Árvore Dinâmica dos 4 Paths da v1 (`Soul`, `Killing`, `Conjuring`, `Death`)** + 6 Confluências + prévia `explain()` na UI + Cancel Windows (#15) + Perfect Parry (#19) + proteção stun-lock (#10) | Trocar nós na UI muda a build da Espada ao vivo no 3D; input buffer limpa no stagger |
| **I05** 🔍 | `0.2.2` | `Intent` com ponto 3D alvo (`targetPoint`) + verbo contextual + spawn declarativo com relações de vínculo (`Parent → Child` / `Owner → Owned`) **+ Auditoria Zero-Base #1** | Invocações, espadas flutuantes e servos (`Conjuring`) nascendo e lutando ao vivo no 3D vinculados ao dono | **Auditoria Zero-Base #1 aprovada** (engine 100% agnóstica, 0 bloat) |
| **I06** | `0.2.3` | Separação de corpos sem furo de aliado + reserva de slots em anel ao redor do alvo + `WorldOverlayPool` GPU (números de dano flutuantes) | **Packs de monstros + Elites com afixos + Guardião 1v1** no 3D sem amontoar + Knockback intencional (#9) + popups de dano | Horda cerca em anéis limpos a 60+ fps; golpe leve não joga inimigo pra fora do combo |
| **I07** | `0.2.4` | `.kcrash` replay determinístico + `RngStream` + `BodyZoneMask` (`u32`) / equipamentos nos `Socket`s refletindo no boneco | **Sistema de Itens ARPG/MMO (refletindo visualmente no boneco!) + Atlas Grind PoE 2 jogável no 3D:** mapa de nós conectados (Horda/Chaos, Guardião 1v1, Cubo, Torre) + Chaves de Zona com afixos + loot no chão + Base ↔ Atlas | **Loop completo de Atlas Grind jogável em 3D** com itens mudando o visual do boneco na hora! |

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
