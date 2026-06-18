# BMM vs Bin-AMM — Two Models of a Continuous Prediction Market

> Side-by-side comparison of the two continuous-market designs in this workspace:
> the **Bin-AMM** that ships in `dekant-sms` (L2-norm CFAMM with a triangular
> smooth-kernel on top), and the **Bayesian Market Maker** (`continues-bmm/`).
> The focus is BMM — Bin-AMM is the anchor you already understand.

Throughout: **Bin** = the bin-based AMM in `programs/dekant-pm` (continuous
markets discretized into 2–256 bins); **BMM** = the Bayesian Market Maker over
parametric beliefs.

---

## 1. The one-sentence difference

- **Bin-AMM is a *quoting* machine.** Price is a deterministic function of the
  reserves vector. There is no belief; the AMM doesn't "think" anything. The
  invariant `Σ(M − r_i)² = M²` and the per-bin reserves *are* the price.
- **BMM is a *learning* machine.** Price = `E_belief[payoff]` against an
  explicit parametric belief `p(θ)` (Gaussian in v1). Every trade is decoded
  into a noisy *signal* about `θ_true`; a Bayesian update moves `(μ, σ²)`. The
  belief is the state; the price is just its expectation.

Everything else falls out of that.

---

## 2. Outcome representation

| | **Bin-AMM** | **BMM** |
|---|---|---|
| Outcome space | Discretized: range `[lo, hi]` is sliced into `N` bins (2–256). | True continuous `θ ∈ ℝ` (or subset). No discretization anywhere. |
| What "the curve" is | A vector of `N` integer reserves + the `k²` invariant. | A parametric PDF `p(θ) = N(μ, σ²)` (v1) — two scalars. |
| Memory cost | `O(N)` per market (a `[u64; N]`). | `O(1)` regardless of how fine the outcome axis is. |
| Tick precision | Bin width `(hi − lo) / N`. Anything sub-bin is invisible. | Limited only by floating-point. |
| Display PDF | `p_i = x_i / Σ x_j` where `x_i = M − r_i` (linear-display, Phase 1 refactor). | The Gaussian PDF itself, drawn directly. |

**Why it matters.** A BTC market in Bin-AMM with bins of `$500` cannot
distinguish `$65,200` from `$65,300`. BMM has no such limit — but pays for it
by being model-dependent (the belief is Gaussian / mixture / Student-t, not
arbitrary).

---

## 3. What gets traded

This is the deepest difference.

**Bin-AMM** trades **bin tokens**. A user buys/sells `tokens[i]` for the `i`-th
bin. The full inventory of "things you can hold" in a continuous market is the
`N` bin outcomes — nothing else. Range bets, calls, puts, etc. must be expressed
by *holding multiple bin positions at once* (e.g. a "Call K" = hold every bin
with `i ≥ ⌈K-to-bin⌉`).

**BMM** trades **user-composed contracts**. A contract is a payoff function
`f(θ)`; the user picks the function. The built-ins are:

| Contract | `f(θ)` |
|---|---|
| Linear | `θ` |
| Call(K) | `max(0, θ − K)` |
| Put(K) | `max(0, K − θ)` |
| BinaryCall(K) | `1` if `θ ≥ K` else `0` |
| BinaryPut(K) | `1` if `θ ≤ K` else `0` |
| Spread(a, b) | `1` if `a ≤ θ ≤ b` else `0` |
| Gaussian(c, w) | `exp(−(θ−c)²/(2w²))` — built-in proximity bet |

So a BMM "range bet" is one position (a `Spread`), not a stack of bin tokens.
On first trade with a given `(type, params)` the engine upserts a row in
`contracts` (deterministic hash of normalized params) so multiple users can
hold the same composed contract.

---

## 4. Pricing

**Bin-AMM** — price comes from the invariant. To buy `Δ` of bin `i`, the AMM
solves for the collateral `c` such that
`Σ_{j≠i}(M' − r_j)² + (M' − (r_i + Δ))² = M'²`
where `M' = M + c`. Closed-form O(N) per quote, deterministic from current
reserves. No "fair price" / "spread" distinction — there's one execution price,
plus a flat `trade_fee_bps` to LPs/protocol.

**BMM** — price is `Price_fair(C) = E_p[f_C(θ)] = ∫ f_C(θ) p(θ) dθ`. For a
Gaussian belief, every built-in payoff has a closed form (Black–Scholes-style
identities — the BMM is essentially BS without the discounting):

```
Call:           σ φ(d) + (μ − K) Φ(d),    d = (μ − K)/σ
Put:            σ φ(d) − (μ − K) Φ(−d)
BinaryCall:     Φ(d)
BinaryPut:      Φ(−d)
Spread(a,b):    Φ((b−μ)/σ) − Φ((a−μ)/σ)
Gaussian(c,w):  √(w²/(w²+σ²)) · exp(−(c−μ)²/(2(w²+σ²)))
Linear:         μ
```

That's the *fair* price. Execution adds a **4-term spread**:

```
spread = base                                      // s₀·fair, MM revenue
       + γ |mmShort + q| · fair                    // inventory adjustment
       + λ |q| · σ · |∂P/∂μ|                       // adverse selection
       + η · σ · fair                              // volatility premium
```

Bid = `fair − spread`, ask = `fair + spread`, clamped to payoff bounds (a
binary's ask can't exceed `1`). The spread *is* how the MM gets paid — there
is no separate fee. Bin-AMM has nothing analogous; the trade fee is flat, and
"inventory risk" / "adverse selection" are not parameters of the model.

---

## 5. The Bayesian update — BMM's defining trick

Bin-AMM has no belief update. The reserves *are* the belief: after a trade,
the new reserves give the new probabilities, full stop.

BMM has an explicit state-change pipeline on every fill:

1. **Signal extraction** (`extractSignal`). Decode `(contract, q)` into an
   inferred `θ`-location `s` and a weight `w ∈ [0, 1]`:
   - Buying a `Call(K)` ⇒ `s = K + α·σ·(1+intensity)` (trader is bullish).
   - Buying a `Put(K)` ⇒ `s = K − α·σ·(1+intensity)`.
   - Buying a `Linear` ⇒ `s = μ + β·σ·intensity` (above current mean).
   - Buying a `Gaussian(c, _)` / `Spread([a,b])` ⇒ `s = c` (or midpoint).
   - `weight = intensity · (1 − e^(−|q|/q_threshold))` — small trades carry
     little information.
2. **Precision-weighted update** (conjugate Normal–Normal):
   ```
   μ_new = (μ/σ² + w·s/σ_ε²) / (1/σ² + w/σ_ε²)
   σ²_new = 1 / (1/σ² + w/σ_ε²)
   ```
   `σ_ε²` is the assumed noise of a single trader's signal — a per-market
   tuning knob.
3. **Floor**: `σ²_new ← max(σ²_new, σ_min²)` to prevent the MM from becoming
   pathologically overconfident from one direction.

Consequences:
- `σ` **tightens monotonically** under flow. The market gets sharper as more
  trades arrive. In Bin-AMM, the probability vector can drift back and forth
  forever; there is no "uncertainty" parameter that shrinks.
- The MM **learns** the consensus. The Monte-Carlo harness in
  `docs/v1/TDD.md §14` validates this: with informed traders, `μ_final ≈
  θ_true` and the 80% CI is well-calibrated.
- The signal extraction is **heuristic**. The BMM is *not* an LMSR / cost-
  function maker (price ≠ no-arbitrage). It's a heuristic estimator with
  parameters `α, β, λ, γ, η, σ_ε, σ_min, q_threshold, q_max` per market.
  These have defaults but are tunable per market — Bin-AMM has nothing
  comparable to tune.

---

## 6. Market creation

| | **Bin-AMM** | **BMM** |
|---|---|---|
| What the creator commits | Range `[lo, hi]`, `N` bins, kernel width `W`, collateral mint, initial liquidity → on-chain `k²` invariant. | `μ₀, σ₀, R₀` (initial reserve cash), plus an `EngineConfig` blob: `σ_min, σ_ε, s₀, γ, λ, η, α, β, lr, decay, Q_max, q_threshold, reserveAlpha`. |
| First LP | Creator's initial deposit becomes seed liquidity that backs `k²`. | Creator's `R₀` mints `S = R₀` shares at share-price 1 (LP #0). |
| Tuning surface | Bins + kernel width (then liquidity scales after). | A whole config table — defaults from `MODEL.md §14.1`, all editable. |
| Oracle | On-chain `oracle` pubkey on the market account. | An `oracles` row; v1 = admin manual resolve. |

Bin-AMM has roughly *two* knobs that affect math (`N`, `W`). BMM has roughly
*twelve*, because every term of the heuristic signal/spread is parameterized.

---

## 7. Trading flow

**Bin-AMM** — one execution path: `buy_distribution` / `sell_distribution` /
`sell_all`. The instruction takes `(outcome_index, amount)`, walks the
O(N) AMM math, charges `trade_fee_bps`, and commits new reserves. Slippage
protection = `min_tokens_out` / `min_collateral_out`. No solvency gate: the
1:1 payout guarantee (or `s = min(1, k/Σ claims)` scaling in kernel mode)
makes insolvency structurally impossible.

**BMM** — `quote` then `trade`. `quote` is a pure call into `packages/core`:

```
quote → { fair, spread{base, inv, adverse, vol}, execPrice, totalCost,
          projectedBelief, projectedReserve }
```

The chart shows it live as the user drags strikes/centers. `trade` is
serialized per `marketId` (in-process queue + `SELECT … FOR UPDATE` on the
`markets` row) and runs:

```
fair → spread → exec_price → slippage check
     → balance/position check
     → tentative apply (mmShort, cash, belief, position)
     → recompute required reserve
     → solvency gate: cash ≥ 1.2 × Reserve  for risk-increasing trades
                      cash ≥ 1.0 × Reserve  for risk-reducing trades
     → commit (one DB tx) → WS broadcast
```

If the gate fails the engine tries **partial fill** via `solveFill` (binary
search for the largest `q'` that fits), and either fills `q'` or rejects.
This is the "no-buy band" UX — see [`docs/capacity/solvency-and-capacity.md`](capacity/solvency-and-capacity.md).
Bin-AMM has no equivalent; you can always buy if you have collateral.

---

## 8. Reserves, solvency, and the capacity gate

This is where the two models diverge most operationally.

**Bin-AMM solvency by construction.** The vault holds exactly the collateral
needed. For 1:1 WTA (binary/multi/continuous-W=0), `Σ winning_tokens ≤ M` always,
so the vault can pay. For smooth-kernel mode, the on-chain `scaling_factor =
min(SCALE, k · SCALE / Σ K_i · trader_totals[i])` is stamped at resolve time and
shrinks payouts pro-rata if claims would exceed `k`. There is no continuous
"required reserve"; solvency is enforced *at settlement*, not at trade time.

**BMM solvency as a continuous gate.** The MM is short every outstanding
contract. Its liability at outcome `θ` is

```
L(θ) = Σ_C mmShort[C] · f_C(θ)
```

The **required reserve** is `Reserve = Quantile_α(L(θ); θ ~ belief)` — the
99th-percentile worst-case payout, computed analytically for monotone payoffs
or by 50k-sample Monte Carlo over the belief otherwise. The gate is

```
cash ≥ 1.2 × Reserve     // to OPEN new risk
cash ≥ 1.0 × Reserve     // to REDUCE risk
```

A buy raises `mmShort[C]`, so it almost always *raises* `Reserve`. When the
cash/reserve ratio sits in `[1.0, 1.2)` the market is solvent but rejects every
risk-increasing buy until either (a) someone sells (reduces `mmShort`),
(b) an LP deposits (raises `cash`), or (c) the belief shifts enough that
expected liability drops. This is what `capacity/` documents at length.

**Key insight.** Bin-AMM does its solvency math *once*, at resolution, by
scaling. BMM does it *every trade*, by VaR. Both are correct — they pay
different costs:

- Bin-AMM: traders accept payout dilution post-hoc (the `scaling_factor` can
  cut their claim) but never see rejected trades.
- BMM: traders never see diluted payouts (winners always get `q · f(θ*)` in
  full) but they can see rejected/partial buys when the book is full.

---

## 9. Liquidity provision (LP)

**Bin-AMM LP** is a token-AMM-style pool: LPs deposit collateral pro-rata
into the bin reserves (the vault), mint LP shares, earn `lp_fee` on every
trade, and on resolution receive the residual after winners are paid. LP
shares are bookkeeping for "your slice of the residual + accumulated fees".

**BMM LP** is an *underwriter* pool. The pool *is* the MM's cash reserve.

| Quantity | Formula |
|---|---|
| NAV (pool equity) | `NAV = cash − E_p[L(θ)] = cash − Σ_C mmShort[C] · Price_fair(C)` |
| Share price | `NAV / S_total` |
| Deposit of `D` | mints `ΔS = D · S_total / NAV_before` shares, `cash += D` |
| Withdrawal of `ΔS` | pays `cash_out = (ΔS/S_total)·NAV`, only if `cash − cash_out ≥ 1.2·Reserve` |
| Final LP claim | at resolution: `(your_shares / S_total) · cash_final` where `cash_final = cash − Σ user payouts` |

Two effects to notice:

1. **NAV is mark-to-model.** It moves continuously with the belief and the
   book. The LP's P&L is *visible at every tick*, not just at resolution.
   Bin-AMM LPs have no comparable live mark.
2. **LP capital == trader capacity.** The reserve a trader hits as a buy gate
   is the same number that backs the LP's claim. More LP ⇒ more capacity.
   That's why "add liquidity" is the documented unblock path for a stuck
   market.

---

## 10. Resolution & payouts

**Bin-AMM.**

- Oracle reports the winning bin (or a θ inside a bin for continuous markets).
- For 1:1 WTA: each holder claims `tokens[winning_bin]` collateral, 1-for-1.
- For smooth-kernel: weight every bin by `K(i, win, W) = max(0, 1 − |i−win|/(W+1))`,
  compute `scaling_factor = min(1, k / Σ K_i · trader_totals[i])`, holder of
  bin `i` claims `tokens[i] · K(i, win, W) · scaling_factor`.
- LP claims the residual after all winners settle. Solvency is preserved by
  the `min(1, …)` on `scaling_factor`.

**BMM.**

- Oracle reports `θ*` (any real number — no bin snap).
- For each position: `payout = q · f_C(θ*)`. Exact, not scaled.
- LP claims `(shares / S_total) · cash_final` after all trader payouts.
- Claim model is **explicit and idempotent** — payouts are computed at
  RESOLVED, credited only when the user clicks Claim (per the brief).

**Proximity reward**:

- Bin-AMM treats proximity as a **settlement-time mechanism**: the triangular
  kernel `K(i, win, W)` is applied to *every* holder's bin tokens. The user
  doesn't pick a proximity rule — the market does.
- BMM treats proximity as a **contract type**: the user *buys a Gaussian
  contract* `f(θ) = exp(−(θ−c)²/(2w²))` and gets natural proximity payoff by
  construction. Standard Calls/Puts settle as standard Calls/Puts. The doc
  also describes optional tiered/multiplier settlement adjustments, off by
  default.

So in Bin-AMM proximity is a market-wide property; in BMM it's a choice the
trader expresses by composing the right contract.

---

## 11. The score-line summary

| Axis | Bin-AMM | BMM |
|---|---|---|
| Outcome representation | `N` discrete bins (2–256) | Continuous `θ`, parametric belief `p(θ)` |
| Belief | Implicit (reserves) | Explicit `(μ, σ²)`, Bayesian-updated |
| Per-market state | `O(N)` reserves vector | `O(1)` (μ, σ) + per-contract `mmShort` |
| Tick precision | Bin width | Float-precision |
| What users trade | Bin tokens | Composed contracts (Linear/Call/Put/Binary/Spread/Gaussian) |
| Range/call/put bets | Multiple bin positions | Single contract |
| Pricing | Deterministic from reserves (CFAMM invariant) | `E_p[f]` + 4-term spread |
| Fees / MM revenue | Flat `trade_fee_bps` | Spread (base + inv + adverse + vol) |
| Slippage protection | `min_tokens_out` / `min_collateral_out` | `maxPrice` (per-quote) |
| Solvency mechanism | Structural (1:1) + `scaling_factor` at resolve | Continuous VaR-based reserve + capacity gate |
| Capacity gate (mid-trade) | None — buys always succeed if you have collateral | `cash ≥ 1.2·Reserve` to open risk; partial fills, "no-buy band" possible |
| LP economics | Pool of bin reserves; fees + residual | Underwriting pool; NAV mark-to-model; share price = NAV/S |
| Learning | None — reserves drift with flow but no `σ` shrinks | `σ²` shrinks under conjugate Bayesian updates |
| Proximity reward | Market-wide kernel `K(i,win,W)` | Per-contract: `Gaussian(c,w)` payoff |
| Resolution | Oracle picks winning bin/value; `scaling_factor`-scaled WTA claims | Oracle picks `θ*`; full `q · f_C(θ*)` claims |
| Math complexity per trade | O(N) (sum across bins) | O(1) closed-form per built-in contract; MC reserve when needed |
| Tunables | Bins, kernel width, fee | μ₀, σ₀, R₀, σ_min, σ_ε, s₀, γ, λ, η, α, β, q_max, q_threshold, reserveAlpha |

---

## 12. When each shines

- **Bin-AMM is right when** you need provable on-chain solvency without a
  capacity gate, the outcome space is naturally discrete or coarsely
  discretizable, and you want zero parameter tuning per market. The price of
  admission is `O(N)` per-trade compute and bin-width precision.
- **BMM is right when** you need *true* continuous outcomes, you want the
  market to *learn* (consensus `μ`, shrinking `σ`), you want users to express
  rich claims (calls, puts, ranges, proximity) as single positions, and you
  can tolerate a capacity gate + per-market parameter tuning + an off-chain
  trust assumption (the MM is the trade engine, not a deterministic AMM).

Roughly: Bin-AMM is a **token AMM specialized to outcome bins**; BMM is a
**Bayesian estimator with a quoting layer bolted on**. Same product surface
("bet on a number, get paid by proximity to truth"), opposite implementations.

---

## 13. Roadmap hooks (BMM-only)

The Bin-AMM is essentially feature-complete at v1. BMM has a documented
multi-version plan that reuses the same engine:

- **V1 (shipped)** — Gaussian belief, single-mode, 1× cash-collateralized.
- **V2** — Multi-modal beliefs (Gaussian mixture, Student-t) behind the same
  `BeliefModel` interface; adaptive parameters (EWMA `σ_ε`); dispute resolution.
- **V3** — Leverage / margin / shorting, liquidation engine, insurance fund,
  and **MM hedging** (the MM takes its own offsetting positions to flatten
  `L(θ)` and shrink its reserve).

Bin-AMM has no roadmap counterpart for any of these — they're features the
parametric-belief model unlocks structurally.
