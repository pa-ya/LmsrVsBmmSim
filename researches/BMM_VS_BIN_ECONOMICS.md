# BMM vs Bin-AMM — Economic Comparison

> Companion to [BMM_VS_BIN.md](BMM_VS_BIN.md), which compares the **mechanics**.
> This one compares the **economics**: capital requirements, trader payoffs,
> LP profitability and risk, price impact, slippage, and which side is more
> attractive to play.
>
> All numbers in worked examples use the defaults: Bin-AMM `trade_fee_bps=30`
> (0.3%, 50% to LPs), BMM `s₀=0.01, γ=0.0005, λ=0.5, η=0.05`, `σ_min = 0.1·σ₀`,
> `σ_ε = 1.0·σ₀`. They're illustrative; the comparative *shape* of each metric
> is what matters.

---

## 1. Initial liquidity — what does it cost to launch?

**Bin-AMM.** The creator must seed enough collateral that `k² = Σ(M − r_i)²`
gives sensible prices across the `N` bins. In practice that means depositing
roughly `M ≈ initial_liquidity` collateral such that each bin starts with a
non-trivial `M − r_i`. With `N` bins and an even prior:
- Per-bin "starting probability" needs ≥ a few %, otherwise the slippage on
  the first trade is brutal.
- The seed scales roughly linearly with `N`: more bins ⇒ each bin starts
  thinner ⇒ same trade size moves price more ⇒ creator must seed more to
  keep the market usable.
- The creator's deposit **stays at risk** until resolution. If the market
  resolves to a bin that few traders bought, the residual goes back to LPs
  (including the creator). If the market resolves to a popular bin, the
  creator may take a loss vs. seed.

**BMM.** The creator commits **`R₀`** (initial cash reserve) and the prior
`(μ₀, σ₀)`. There is no per-bin starting position; the prior *is* the
liquidity. `R₀` only has to cover the 99%-VaR of the initial book — which is
zero, since `mmShort = 0` at genesis. So:
- **`R₀` can be arbitrarily small at launch**; capacity grows as LPs deposit.
- The first few trades have `mmShort ≈ 0` ⇒ `Reserve ≈ 0` ⇒ the gate is
  inactive ⇒ they're priced cleanly off `(μ₀, σ₀)` alone.
- `R₀` becomes the *capacity ceiling* over time, not a sunk cost at launch:
  raising it on day one isn't more efficient than letting LPs add it as
  needed.

**Net.** Bin-AMM has a real launch cost (you must seed `N` bins). BMM has
essentially a zero-cost launch, with capacity scaling on demand. For a market
creator with limited capital, BMM is dramatically cheaper to bootstrap —
the trade-off is that early traders will hit the capacity gate sooner if no
LPs join, while in Bin-AMM the creator's seed buys them headroom by default.

---

## 2. Trader profitability

### 2.1 What "profit" means in each model

| | **Bin-AMM** | **BMM** |
|---|---|---|
| Win condition | Hold tokens in the winning bin (or neighbouring bins under smooth-kernel). | Hold any contract whose payoff `f_C(θ*) > 0`. |
| Payout formula | `tokens[i] · K(i, win, W) · scaling_factor`. | `q · f_C(θ*)`. Unscaled. |
| Loss case | Wrong bin (or out of kernel range): claim = 0. | `f_C(θ*) = 0` (e.g. Call with `θ* < K`): claim = 0. |

### 2.2 Maximum payout — best case

**Bin-AMM** — bounded by the AMM invariant. The most you can win is the
collateral your bin's tokens represent, scaled down by `scaling_factor =
min(1, k / Σ K_i · trader_totals[i])` if the kernel would otherwise drain the
pool. **Max payout-per-token ≤ 1 collateral unit, always**, and typically
< 1 if many traders crowd the same bin.

**BMM** — bounded only by the payoff function and the user's `q`:
- Binary / Spread / Gaussian: payout per unit ∈ `[0, 1]`, finite.
- Call / Put: **unbounded** above (`max(0, θ−K)` with no ceiling).
- Linear: tracks `θ*` exactly.

But there's a catch: the *price* the user paid scales with `Q_max` and the
spread. A large Call bought when the MM is confident (`σ` small) pays the
full `(θ* − K)` if it wins, but the entry price was already close to that
expected value. The realized PnL is `q·(f(θ*) − exec_price)`, and `exec_price
= fair + spread`. So uncapped *gross* payout, capped *PnL* because pricing is
fair-plus-spread, not LMSR-style fixed-odds.

**Net.** Bin-AMM has a hard per-token ceiling tied to pool size. BMM offers
contracts with no payout ceiling, but the entry price already prices in the
expected value, so the *edge* a trader gets is only the spread + their
information advantage over the belief.

### 2.3 Average / typical payout — neutral trader

For a neutral trader (no edge over the market):
- **Bin-AMM**: expected payout ≈ entry cost minus `trade_fee_bps` (0.3%
  default) and minus any later `scaling_factor` dilution. EV ≈ −0.3% per
  round-trip.
- **BMM**: expected payout ≈ entry cost minus *spread*. Default spread at
  zero inventory and `q=1` is roughly `s₀·fair + η·σ·fair ≈ (0.01 +
  0.05·CV)·fair` where `CV = σ/μ`. For a 10% CV market that's ≈ **1.5%
  round-trip**. For Calls/Puts where `∂P/∂μ` is high the adverse-selection
  term adds more.

**Net.** A neutral, uninformed trader bleeds **more** in BMM than in Bin-AMM
on average, because the BMM spread is doing more work (paying the MM/LPs for
inventory risk + adverse selection + volatility). An *informed* trader can
recover this and more, because their signal moves `μ` toward `θ*`, but the
average uninformed trader subsidizes that.

### 2.4 Where each model's trader gets edge

| | **Bin-AMM** | **BMM** |
|---|---|---|
| Source of edge | Buy a bin the market underprices, hold to resolution. | Buy a contract whose `f_C(θ*) > exec_price`. |
| Edge from information | Yes — your trade moves the reserves, but you still capture the difference between your entry probability and the true outcome. | Yes — *and* you also move the belief, which can move the price for subsequent same-direction trades against you (price impact eats edge). |
| Edge from timing | Limited — first mover gets the cheapest tokens. | Strong — first mover trades against an unmoved belief, gets the tightest spread; later same-direction trades pay more (`σ` tightens, `∂P/∂μ` grows). |
| Edge from contract design | None (only bin choice). | Yes — choosing the right *shape* (range vs binary vs Gaussian) is itself a strategy. |

---

## 3. LP profitability & risk

### 3.1 How LP earns

**Bin-AMM LP** earns three things:
1. **Fee share** — `lp_fee_share_bps · trade_fee_bps` on every trade (50% of
   30 bps = 15 bps per trade, default). This is **always positive**.
2. **Residual at resolution** — collateral left over after winners claim. In
   1:1 WTA mode this can be substantial when minority bins win; in kernel
   mode `scaling_factor` clamps payouts at `k`, so residual = guaranteed `≥ 0`.
3. **Inventory drift**: if reserves drift away from where the truth lands,
   the LP captures it via residual.

LP loss case: a heavily-favoured bin wins and the kernel pulls in many
traders; residual is small. But the LP still pocketed fees during life.

**BMM LP** earns:
1. **Spread revenue** — every trade pays `spread = base + inv + adverse +
   vol`. All of it goes into `cash`. This is the dominant LP income source
   (BMM has no separate fee).
2. **Mark-to-model NAV** — `NAV = cash − E_p[L(θ)]`. NAV moves up when:
   - Belief drifts toward outcomes where `Σ mmShort · f_C` is small (the
     book becomes less liable).
   - Spread accrues without offsetting liability growth.
3. **Settlement residual** — `(shares / S_total) · (cash − Σ user_payouts)`.

LP loss case: the belief settles in a "bad" region — one where the book is
heavily one-sided and the MM owes a lot. Bayesian learning *helps* here
(σ shrinks toward truth) but doesn't eliminate the risk; flow-driven moves
can leave the MM exposed if a sequence of informed traders pushes the
belief into a corner that resolution then disproves.

### 3.2 LP-vs-trader: who bears what

| Risk axis | **Bin-AMM LP** | **BMM LP** |
|---|---|---|
| Inventory risk | Implicit — encoded in reserves. Bounded by `M`. | Explicit — `mmShort[C]` per contract, `L(θ)` curve, bounded by 99%-VaR `Reserve`. |
| Adverse selection | Eats into residual but uniformly (no per-trade adjustment). | Charged per-trade via the `λ` spread term. So adverse selection is *priced in* and recovered immediately, not at resolution. |
| Information loss to informed traders | Captured ad-hoc by the AMM curve. | Capped by `α`, `σ_ε`, and σ_min — informed traders can move belief, but only by an amount controlled by config. |
| Volatility exposure | Same regardless of σ. | Charged per-trade via the `η` spread term. Wider σ ⇒ wider spread ⇒ more LP income. |
| Capacity exhaustion | Never (no gate). | Possible — when `cash → 1.2·Reserve` the market refuses risk-increasing buys until LPs add capital or sells unwind. LP can deploy capital to *unlock* more spread income. |
| Time exposure | Until resolution. | Until resolution, but withdrawable mid-life subject to `cash ≥ 1.2·Reserve`. |

### 3.3 LP volatility

**Bin-AMM** LPs see no live PnL between launch and resolution — only fee
accrual and "what happens at settlement". P&L distribution is roughly
bimodal: favoured-bin wins ⇒ small residual; underdog wins ⇒ big residual.

**BMM** LPs see continuous NAV moves on every trade. P&L distribution is
much smoother because spread accrues every trade and only the *liability
curve* moves on a belief update — and the belief tends to shrink toward
truth. The MC harness in `MODEL.md §17.3` shows MM profitability is reliably
positive under informed flow, mixed under pure-noise flow.

### 3.4 How traders' actions affect LP

- **Bin-AMM**: each trade pays a flat fee (LP wins) and shifts reserves
  (LP residual outcome shifts). LP can't do anything about it — they're
  passive.
- **BMM**: each trade pays spread (LP wins) **and** updates the belief
  (LP's NAV mark moves). A trader pushing the belief *away from* truth
  hurts the LP if the market resolves before the next informed trade
  corrects it. Conversely, informed flow helps LPs by tightening σ and
  shrinking `Reserve`, freeing capacity and letting more trades happen.
- **BMM has a feedback loop**: more LP cash ⇒ higher capacity ⇒ more
  trades ⇒ more spread ⇒ more LP income. Bin-AMM has no such loop; LPs
  capacity is set once by the initial seed.

---

## 4. Price impact

Definition: how much one trade moves the next quote.

**Bin-AMM** — price impact is **mechanical**. A buy of `Δ` tokens at bin
`i` changes that bin's reserve from `r_i` to `r_i + Δ_tokens`, which moves
the implied `p_i = (M' − (r_i + Δ_tokens)) / Σ x_j`. Impact is:
- Roughly proportional to `Δ / x_i` (your trade size vs current liquidity
  in the bin).
- **Symmetric** — a sell of the same `Δ` produces the inverse change.
- **Bounded** — you can never push `p_i` above 1 or below 0 (the invariant
  prevents it).
- **Persistent** — the new reserve sticks until someone else trades.

**BMM** — price impact has **two** components:
1. **Belief update**: the trade shifts `(μ, σ²)` per the Bayesian formula.
   Magnitude is governed by `α`, `β`, `σ_ε`, `weight = intensity · (1 −
   e^(−|q|/q_threshold))`. So small trades (`|q| << q_threshold`) move the
   belief barely at all; this is *intentional noise filtering*.
2. **Inventory penalty**: `mmShort[C] += q` raises the inventory term `γ ·
   |mmShort| · fair` of the spread. The next buy of `C` is more expensive
   even if the belief didn't move.

Key differences:
- BMM impact is **asymmetric**: buying a Call pushes `μ` *up* (the trader
  was bullish) → next Call gets pricier. Selling pushes `μ` *down*. The
  belief is a one-way street that flow shapes.
- BMM impact is **state-changing**: σ shrinks (cannot un-shrink, except
  via the simplified-update decay flag) so the market is *less* responsive
  to the next trade. This means the *first* trade of a new informed wave
  carries the most signal weight.
- BMM impact is **size-clipped**: clamped by `q_max` (intensity floor).

For a worked feeling: in Bin-AMM with `M = 1M`, a `$10K` buy on a 50% bin
moves it to roughly 50.5%. In BMM with default `σ_ε = σ₀`, `q_max = 500`,
buying `q = 50` of a Linear contract moves `μ` by about `0.5·β·σ·0.1 ≈ 5%
of σ`. Whether that's "more" or "less" impact depends on the comparison
basis, but the *character* is utterly different.

---

## 5. Slippage

Slippage = difference between expected/quoted price and the price you
actually pay.

**Bin-AMM**:
- Quoting and execution use the **same closed-form**, so quoted price is
  exact for the instantaneous state.
- Slippage between quote and execution is from **interleaved trades** by
  others moving reserves. Protected by `min_tokens_out` /
  `min_collateral_out`.
- Within a single trade, the curve is convex (bigger size ⇒ worse
  per-token price). The slippage curve is monotone and predictable.

**BMM**:
- Quote and execution use the same engine; per-market serialization (queue
  + `SELECT … FOR UPDATE`) means *no* one can sneak between your quote and
  your fill **within the same market**.
- The `maxPrice` slippage param protects against you misjudging the spread
  (e.g. `inv_adj` was higher than the UI rendered).
- Within a single trade, two slippage sources: (a) the spread terms scale
  with `|q|` (linear in `|q|`), (b) the solvency gate can shrink your fill
  to a `partial`. Slippage curve is **linear-then-cliff**: linear from the
  spread, hard cap at `solveFill(q_max_executable)`.

**Quantitatively**:
- Bin-AMM round-trip cost for a small trade: `2 · trade_fee_bps = 60bps`.
- BMM round-trip cost for a small trade: `2 · spread ≈ 200–500 bps` at
  defaults (1% base + volatility + adverse). The spread is the LP's income
  channel.

This makes Bin-AMM **dramatically cheaper to trade in/out** for a passive
trader who's just gaining exposure. BMM only pays back if the trader has
enough information edge to overcome that spread.

---

## 6. Worked side-by-side: 50/50 binary, $1k bet

A binary market on "BTC > $70k by month-end", currently priced at 50%, with
$1k of collateral committed. Assume `θ* = $72k` (the answer is "yes"). Both
markets are well-capitalized.

| | **Bin-AMM (binary, N=2)** | **BMM (BinaryCall K=70k)** |
|---|---|---|
| Tokens / units bought | ~2000 YES tokens (at ~$0.50 each, after slippage) | `q ≈ 2000` of `BinaryCall(70k)` (`fair ≈ 0.5`, spread adds a few %) |
| Fee paid | `$1000 · 0.003 = $3` | `~$1000 · (1% + 5%·σ/μ + small inv + small λ) ≈ $15-40` (depending on `σ/μ`) |
| Belief after trade | Reserve nudges: `p_yes ≈ 50.2%` | `μ` rises by ~ `1·β·σ·0.4·intensity`, `σ` tightens slightly |
| Payout at `θ* = 72k` | `2000 · 1 · scaling_factor` collateral. With kernel and minimal crowding, ≈ $1990. | `2000 · 1 = $2000` collateral. |
| Realized PnL | ≈ +$987 | ≈ +$960 to +$985 (depending on entry spread) |

Same direction, similar magnitude — but the BMM trader paid more upfront
(spread). The BMM LP captured that spread immediately and continuously,
while the Bin-AMM LP captured a flat $3 fee + whatever residual is left.

For a market with *bad* trader information (everyone bought YES and answer
was NO):
- Bin-AMM: YES holders get $0, NO holders split a large residual + fees.
  LP collects fees.
- BMM: BinaryCall holders get $0, BinaryPut holders pay `q · 1`. LP
  collected spread along the way, and now keeps the cash everyone paid.

In the all-wrong-flow case both LP sides win big. In the all-right-flow
case Bin-AMM LP loses residual (winners drain pool), BMM LP loses
expected liability (winners drain cash) — but BMM still has spread income
that Bin-AMM doesn't.

---

## 7. Verdict — which is more appealing?

This is a judgment call, but the *direction* of the trade-offs is clear.

### As a trader

| Profile | Better in |
|---|---|
| **Casual / passive** — wants cheap entry, simple "pick the right outcome", no information edge. | **Bin-AMM**. 60 bps round-trip vs 200+ bps. |
| **Informed / analytical** — has a numeric forecast with conviction. | **BMM**. The user can express the exact view (Call at a specific K, Spread over a range, Gaussian around a target). In Bin-AMM, they'd have to express it as a portfolio of bins, paying slippage on each. |
| **Continuous-outcome bettor** — wants to bet on "exactly $65,200". | **BMM** clearly. Bin-AMM rounds to bin width. |
| **Range bettor** — wants "between $60k and $70k". | **BMM** — one `Spread` position. Bin-AMM = 20 bin positions to manage. |
| **Capital-efficient** — wants to enter/exit quickly. | **Bin-AMM** — no capacity gate, no partial fills, lower fee. |

**Average trader experience**:
- Bin-AMM is **easier** and **cheaper per trade**, but pays no respect to
  precision — you can only bet on the bin grid.
- BMM is **more expressive** and **more expensive**, and rewards skill more
  than convenience.

**Net trader appeal**: Bin-AMM for the median user; BMM for users with an
edge or a non-trivial view.

### As an LP

| Concern | Better in |
|---|---|
| **Income predictability** | **BMM**. Spread accrues every trade, with three components actively pricing inventory/adverse/vol risk. Bin-AMM LP income is one flat fee per trade. |
| **Live P&L visibility** | **BMM**. NAV marks continuously; Bin-AMM only marks at resolution. |
| **Capital flexibility** | **BMM**. Mid-life deposit/withdraw with solvency gate; Bin-AMM locks LP until resolution. |
| **Worst-case loss** | **Bin-AMM**. Loss is bounded by `M − fees` (you can't lose more than initial deposit). BMM loss is bounded only by `cash` (insurance fund covers shortfall in v1, but design caps are 1× cash). |
| **Operational simplicity** | **Bin-AMM**. No tuning, no per-market config, no capacity-gate dynamics. |
| **Upside from informed flow** | **BMM**. Belief tightens ⇒ spread accumulates ⇒ NAV rises. Bin-AMM LP just sees the residual at the end. |
| **Downside from adverse flow** | Roughly equal in magnitude, but BMM prices it explicitly (`λ` term), so the LP is *paid more* during adverse flow rather than just absorbing it post-hoc. |

**Net LP appeal**: BMM is materially more attractive for an active LP who
wants visible income, mid-life flexibility, and exposure that auto-prices
risk. Bin-AMM is friendlier for a "deposit and forget" LP who doesn't want
to think about reserve gates and belief dynamics.

### Overall

- **Bin-AMM** is the better choice for a *retail / casual* prediction
  market: cheaper trades, simpler UX, lower capital requirements for
  traders, no rejected fills. Trade-off: discrete bin grid, no learning,
  LP gets a flat fee.
- **BMM** is the better choice for a *professional / analytical* prediction
  market: true continuous outcomes, expressive contracts, continuous LP
  earnings, learning consensus. Trade-off: higher trading cost, capacity
  gating, parameter tuning, more LP risk modelling.

Roughly: **Bin-AMM is the Robinhood; BMM is the OTC desk**. Both work; they
serve different participants.
