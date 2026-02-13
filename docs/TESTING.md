# Testing

## Lokal (Unit)

```bash
npm test
```

## Dry-Run auf Base

1. `.env` setzen (RPC, Leader, Follower)
2. `DRY_RUN=true`
3. Starten:

```bash
npm run dev
```

## Live auf Base (kleine Limits)

1. `DRY_RUN=false`
2. `TOKEN_ALLOWLIST` und `MAX_TRADE_USD` konservativ setzen
3. Starten und Logs beobachten.

## Fork (optional)

Ein Fork-Test benötigt ein lokales EVM-Tool (z.B. anvil) und eine Base-RPC URL mit Zugriff.
Dieses Repo enthält bewusst keinen Fork-Runner, damit das Setup schlank bleibt.

## Sepolia (optional)

Wenn du die Logik end-to-end ohne Mainnet-Risiko testen willst, setze das Projekt für Base Sepolia auf.
Dazu müssen Chain-IDs/Endpoints und Token-Adressen angepasst werden.
