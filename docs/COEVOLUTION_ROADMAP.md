# Roadmap v1 — Kairos Engine + Pathless Heaven (5 Fatias Cirúrgicas)

> **Escopo Fechado da v1:** **1 Arma (Espada `jian`, arquitetura aberta para N armas)** + **4 Paths Puros (`Soul`, `Killing`, `Conjuring`, `Death`) + 6 Confluências** + **5 famílias de peças** + **boneco padrãozão com animações free + itens equipados refletindo no boneco** + **Atlas Grind estilo PoE 2** (`horde`, `guardian`, `cube`, `tower` + Chaves de Zona + bancada de reforja + passivas do Atlas + save simples) rodando em **3D WebGPU no navegador (`kairos dev` / `kairos build --target web`)**.
> **DEPOIS DA FATIA 5: PARA!**
> - **v2 (só após o dono aprovar a v1):** mais Armas, mais Paths (só dados!) e 1ª parte das Quests.
> - **v3+ (fora do escopo — zero hook especulativo):** Raides longas, Barcos, Total War/Blood WASM, Seita Rust, Ofícios BDO, Desktop nativo sem Electron, Mobile, Co-op e MMO.

> **Regras:**
> 1. **Nada entra na engine sem o jogo chamar no mesmo ciclo; o que ficou sem uso sai.**
> 2. **Engine = só primitivas puras e 100% agnósticas** (zero plugins padrão). Tudo de jogo (Paths, peças, itens, Atlas, IA, separação, avisos vermelhos, paleta, popups, HUD, som, efeitos TSL, animação e save) fica em `pathless-heaven`.
> 3. **Zero retrocompatibilidade:** melhorou uma API, apaga o jeito velho na hora.
> 4. **Build/Dev 100% pela `kairos` (`kairos dev` / `kairos build --target web`); `three` como `peerDependency` importado direto no `src/client/` do jogo** (zero wrapper de 1 linha na engine!).
> 5. **Critério único de performance na v1:** não trava na máquina do dono, na horda mais cheia.

---

## Pré-requisito em curso (concluindo agora na engine)
- **Kairos `v0.3.0` → `v0.4.0`:** 1 único armazém ECS (`Transform` embutido, presença, `query`, campos tipados), `owns`/`reads` impostos, determinismo `bun × node`, tag com prazo (`ticks`), ação mínima agnóstica (`gate`, `params`, `windows`, `effects`), `Prefab` + fila de comandos, **`bufferTicks`** + **ponto 3D no `Intent`**, e corte de gordura sem uso (`timeScale`, `WakeHeap`, `setParent`, `lineDrag`, `CameraOrigin`).
- **Assim que `v0.4.0` fechar, a engine fica congelada para features novas** — foco total nas 5 Fatias jogáveis do `Pathless Heaven`!

---

## As 5 Fatias da v1

| Fatia | Jogo (`pathless-heaven`) | Engine (`kairos`) | Portão de Aceite |
|---|---|---|---|
| **1. Jogar** | Página 3D (`kairos.config.ts` + `src/client/`): primeiro cápsulas jogáveis, depois boneco padrão + animações free (`AnimationMixer`), Espada `jian`, 1 nó de horda, avisos vermelhos, luz quente lateral 30–35° + sombra azul fria + env map (aço) + sombra de contato + tiles girados + tela de morte *"morreu para X, chefe com Y%"* | Só correções (`VolumeOverlay` com `MeshBasicMaterial` `fog: false`); **`client/` congelado** | **O dono abre `kairos dev`, mata uma horda e morre** |
| **2. Sentir** | Hitstop (`FxClock`), flash de impacto, knockback, números de dano (sprites Three), cancel windows, Perfect Parry, 5–8 sons sem silêncio inicial, mesmo resultado a 30/60/120 fps | `bufferTicks` no input + **em paralelo: `examples/tank` (≤250L) e `examples/city` (≤200L)** provando a engine fora de ARPG *(revelam viés, não justificam primitiva nova)* | **O dono diz "o golpe é gostoso" — senão não avança** |
| **3. Montar** | UI leve para trocar peças nos 5 slots e nós dos 4 Paths ao vivo (trocas com custo real + sinergias por tag; nenhum Path vence tudo igual), invocações (`Conjuring`), separação de corpos (sistema ECS no jogo) | Ponto 3D no `Intent` | **Os 4 Paths parecem 4 jogos diferentes com a mesma Espada** |
| **4. Viciar** | Loot no chão (`stream("loot")`, raridade 70/22/7/1 com forma+ícone+feixe — nunca só cor, vermelho só perigo), item refletindo no boneco (`Socket` + `setVisibilityMask`), fim do nó = Draft 1 de 3, Cubo = Push Your Luck (sacar ou +1 sala), Pity Timer visível, mapa do Atlas, Chaves, os 4 tipos de nó, 1 bancada de reforja (só consome, sem dinheiro infinito), passivas do Atlas, save simples (`effect/KeyValueStore` + `Schema`) | **Nada** | **O dono termina um nó e quer abrir o próximo** |
| **5. Fechar** | Elites com afixos, 1 efeito marcante em TSL por Path + bloom seletivo + poças, teste na horda mais cheia e em clone limpo dos 2 repos, ajustes do que o dono apontar (feedback **Push / Kill / Leave alone**) | Auditoria final Zero-Base (Claude Opus 5.6) e apagar tudo que ficou sem uso | **PARA!** |
