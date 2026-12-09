# frailejon-agents — bounty Backend, Automation & Agents

Entrega del equipo Frailejón al bounty **Backend, Automation & Agents** de Caatinga Bounties. El contexto común (fechas, reglas del evento, Caatinga, entorno) está en `../CLAUDE.md`; leerlo primero.

- Página del bounty: https://bounties.grantfox.xyz/events/caatinga-bounties/bounties/6a96280a-a263-439e-857d-6f1e7326542e
- Premio: **~150 USDC, un ganador**. Entregas al 2026-12-08: 4. Remoto (no exige presencia).
- Lane: "Backend, automations and agents": servicios alrededor de contratos (APIs de pago, keepers, indexers, oráculos).

## Enunciado (resumen fiel de la página)

**Reto:** construir un servicio backend, sistema de automatización o agente de IA que interactúe con contratos Soroban desplegados con Caatinga. El servicio debe **resolver los contract IDs desde los artefactos versionados** y **seguir siendo confiable durante los cambios de ciclo de vida del contrato** (upgrades).

Ejemplos que dan: **API de agente de IA con pagos vía x402 o MPP**; keeper de liquidación o rebalanceo; indexador de eventos con API consultable; oráculo o relayer de datos off-chain.

**Rules (obligatorias):**
1. Desplegar al menos un contrato Soroban con Caatinga.
2. Resolver los contract IDs desde los artefactos de Caatinga, no hardcodeados.
3. Demostrar que el backend sigue operando después de un upgrade del contrato.
4. Manejo de errores, reintentos e idempotencia apropiados.
5. Documentar el manejo seguro de llaves sin commitear secretos.
6. Entregar un servicio backend ejecutable.

**Deliverables:**
- Repo público en GitHub.
- Instrucciones de arranque del backend.
- Configuración de despliegue del contrato y artefactos.
- Demostración del upgrade del contrato **mientras el servicio corre**.
- Evidencia del manejo de fallos.
- Video demo ≤ 3 min.
- Caatinga friction log (`docs/friction-log.md`).

## Idea propuesta (por decidir con el usuario)

**API de datos que cobra con x402 + contrato de créditos/uso en Soroban.** Un agente paga por llamada con x402 (USDC testnet); el backend verifica el pago y registra el consumo en un contrato `usage-ledger` (o acredita saldo prepago) cuyo ID **lee de `caatinga.artifacts.json` en caliente**. Durante la demo se hace `ctg upgrade usage-ledger` (in-place, mismo contractId, nueva versión con un campo/evento extra) y el servicio sigue atendiendo sin reiniciar; se muestra que detecta el nuevo `wasmHash` en los artefactos.

- Base x402 ya probada: `../../codigo-402` (`@x402/express`, `@x402/fetch`, `@x402/stellar`, facilitator `https://www.x402.org/facilitator`, API en puerto 4021). Verificar la API actual de x402 con ctx7 antes de usarla.
- Idempotencia: clave por pago (hash de tx / nonce x402) guardada en el contrato o en una tabla local; reintentos con backoff ante errores de RPC; respuestas claras si el contrato está en upgrade.
- Llaves: identidad del Stellar CLI para desplegar; el backend firma con una cuenta de servicio cuya llave viene de Doppler o `.env` local ignorado. Documentarlo en `docs/key-management.md`.
- Evidencia de fallos: tests + script que provoca RPC caído, pago inválido, pago repetido, contrato en upgrade, y muestra la respuesta.
- Si usa contenedores, seguir la skill `personal-skills:dev-setup` (Docker Compose, puertos verificados).

Alternativas si el usuario prefiere: indexador de eventos con API, o keeper.

## Plan sugerido

1. Instalar lo que falta (ver `../CLAUDE.md`), `npx ctg init . --minimal`, `ctg doctor`.
2. Contrato con `upgrade(new_wasm_hash)` admin-gated + tests. `ctg deploy` y commitear artefactos.
3. Servicio (Node 22 + TypeScript o JS ESM) que carga contract IDs desde `caatinga.artifacts.json` / `@caatinga/client`, con x402 en la ruta de pago.
4. Script de demo: arranca servicio → agente paga en bucle → `ctg upgrade` → el bucle no se corta.
5. README con tabla de cumplimiento e instrucciones de arranque; friction log al día.
6. Video ≤ 3 min. Subir repo público (pedir OK al usuario antes de crear el repo en GitHub).
