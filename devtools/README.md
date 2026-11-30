# CAFS devtools

A local operations dashboard. It reads production data and shows what is going
wrong, why, and who it affects. It runs on your machine only and is never
deployed: Railway builds `server/`, so nothing here ships.

## Why it exists

The 7 batches stuck off-chain had been failing on a loop for some time with
`execution reverted (unknown custom error)` in the logs, and nothing surfaced
it. Finding the cause meant reading logs by hand, decoding a 4-byte selector,
and simulating the failing call. This does all of that every 30 seconds.

## Read-only by construction, not by promise

- The config has **no private key and no wallet seed**, so the process cannot
  sign anything. `src/env.js` exits if one is present.
- Every database statement runs under `SET default_transaction_read_only = on`.
- It listens on `127.0.0.1` only, because it holds a production database URL.

## Setup

```bash
cd devtools
pnpm install
cp .env.devtools.example .env.devtools   # then fill it in
pnpm dev                                 # http://127.0.0.1:4500
```

`.env.devtools` is gitignored and separate from `server/.env`, so the two
cannot interfere.

## What each panel answers

| Panel | Question |
| --- | --- |
| Alerts | What needs attention right now, worst first |
| Totals | How many batches at each stage, how many off chain |
| Throughput | How much came in and went out over 24 hours, 7 days, 30 days |
| Chain | Is the RPC up, is the registry paused, does it trust the forwarder, is the relayer funded, is anything stuck |
| Batches behind the chain | Which batches, how far behind, the weight being sent, and the exact revert reason for the next write |
| Operator roles | Which wallets hold which roles on the RoleManager currently configured |
| Recent batches | What was registered in the last 7 days, by whom, with payment and chain status |
| Who recorded what | Per operator: batches, weight in and out, how many of theirs are off chain |
| By hub | Per hub: batches, active operators, weight in and out, yield |
| Activity | Every recorded event, who did it, and any note |
| Payments | Which fees have sat pending too long |

Identical revert reasons across several batches are grouped into one alert,
because a shared cause is a deployment or permission problem rather than a
batch problem. An absence of activity raises an alert too: a hub that stops
recording looks exactly like a hub with nothing to record, and nobody reports
silence.

## How it gets the real revert reason

The forwarder discards the target's revert data, which is why the server log
only ever showed "unknown custom error". `diagnoseBatch` simulates the call
straight at the registry with `from` set to the operator's wallet, where
`_msgSender()` falls back to `msg.sender` and the same checks run.

It mirrors the server's weight handling exactly, including the kilogram or
gram unit a batch was registered with. Simulating in the wrong unit would
report a revert the server never actually hits.
