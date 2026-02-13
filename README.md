# Base Copy Bot (v1)

Dieses Projekt ist ein Copy-Trading Bot für Base, der Trades einer Leader-Wallet beobachtet und (nach Regeln) auf einer Follower-Wallet repliziert.

## v1 Scope

- Nur Spot-Swaps (ERC20↔ERC20, ETH/WETH)
- Token-Allowlist/Denylist
- Slippage-Limit
- Quote-Routing über mehrere Quellen (Aggregator/Quoter)

## Setup

1. Abhängigkeiten installieren

```bash
npm install
```

2. `.env` anlegen

```bash
cp .env.example .env
```

3. Start

```bash
npm run dev
```

## Hinweis

Copy-Trading ist riskant. Dieses Repository liefert keine Finanzberatung.

