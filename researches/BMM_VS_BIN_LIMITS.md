# BMM vs Bin-AMM — Limitations & Extensibility

> Third in the series. [BMM_VS_BIN.md](BMM_VS_BIN.md) compared **mechanics**;
> [BMM_VS_BIN_ECONOMICS.md](BMM_VS_BIN_ECONOMICS.md) compared **economics**.
> This one compares **what each model can't do**, **what one offers that the
> other can't**, and **how far each can be extended**.

---

## 1. Hard limitations

### 1.1 Bin-AMM hard limits

| Limit | Source | Workaround |
|---|---|---|
| Outcome resolution = bin width `(hi−lo)/N` | The model itself: there is no sub-bin state. | Increase `N`. Capped at `MAX_BINS = 256` (program limit), with a frontend `SAFE_MAX_BINS = 200` to stay below the Solana CU cliff. So real-world floor on resolution is `(hi−lo)/200`. |
| Per-trade compute cost is `O(N)` | Loops over bins in `buy_distribution` / `sell_distribution` / `sell_all`. | None at protocol level — this is structural. CU budget caps `N`. |
| No price impact below bin granularity | Reserves are integers per bin. | None. |
| No proximity payout *choice* | The smooth-kernel is market-level (`kernel_width` on the Market account, set at creation). Traders can't pick "I want a wide kernel" — they get whatever the creator set. | None — by design. |
| Account size scales with `N` | `Market` account holds `[u64; N]` reserves + per-bin scratch. Hits Solana's 10KB account size as `N` grows. | Bigger `N` requires reallocs. |
| No leverage / shorting | Buying a bin = locking collateral 1:1. Cannot go short. | None — adding leverage would break the structural 1:1 solvency guarantee. |
| No "I'm betting θ ∈ [a, b]" as a single position | Must hold multiple bin tokens, fee on each. | None at protocol; the frontend could compose multi-bin "basket" buys. |
| No directional contracts | Cannot express "θ > K" cheaply. To bet `θ > K` you must buy every bin with `i ≥ K_bin`. | Frontend composition only. |
| Belief drift only from trades | No information channel beyond order flow. | None. |
| Cannot tune learning rate | There is no learning. Reserves *are* the state. | Out of scope. |

### 1.2 BMM hard limits

| Limit | Source | Workaround |
|---|---|---|
| Belief is parametric | v1 = single Gaussian. Cannot represent arbitrary distributions, multi-modal beliefs, fat tails. | V2 ships mixture + Student-t. V3 adds general parametric families via the `BeliefModel` interface. Truly arbitrary PDFs would require non-parametric belief (large engineering uplift). |
| Signal extraction is **heuristic** | `extractSignal()` infers a fictional `θ`-location from a trade — not derived from optimality. | None mathematically clean. The tuning surface (`α, β, σ_ε, q_max, q_threshold`) lets you match a market's behaviour to historical flow, but it's never theoretically grounded the way LMSR is. |
| Belief overconfidence | `σ` shrinks monotonically under flow. Without correction, the MM stops responding to new information. | Floor `σ_min`. V2 adaptive `σ_ε`. V3 hedging. None of these fully solve it. |
| Capacity gate trips on lopsided flow | When `cash → 1.2·Reserve`, risk-increasing buys are blocked. The market looks open and refuses trades. | LP deposit, sells unwinding the book, or hedging (V3). |
| MM is the **trade engine** (off-chain trust) | The serialized in-process queue + DB lock is the single source of truth. No decentralized verifiability. | Architectural — by definition this is a Web2 design. |
| Reserve = 99%-VaR by Monte Carlo for general books | Costs 50K samples × N contracts per check. | Analytic fast-path when all payoffs are monotone. General custom payoffs degrade to MC. |
| Belief is unit-dependent | `(μ, σ)` are in outcome units (USD, °C…). Mixing markets requires reseating priors. | None — just config hygiene. |
| Heuristic signal can be *gamed* | An attacker who knows the engine's `α, β, σ_ε` can craft a trade that maximally moves belief per dollar spent. | Per-market tuning + `q_max` clamp + `qThreshold` filter + circuit breakers. V2/V3 adaptive params reduce this. |
| Capital is single-pool | All contracts in a market share one `cash`. No isolation between sub-markets. | None at protocol; create separate markets. |

---

## 2. Possibility matrix — what each unlocks

### 2.1 Things BMM can do that Bin-AMM cannot

| Feature | Why BMM can | Why Bin-AMM can't |
|---|---|---|
| **True continuous outcomes** (sub-bin precision) | The belief is parametric, not discretized. | Bins are the state. |
| **User-composable contracts** (Call, Put, Spread, Gaussian, BinaryCall) | Pricing is `E_p[f]` for any `f` — the contract type is just a payoff function. | Only bin tokens exist. |
| **Single-position range bet** | `Spread(a,b)` is one contract. | Must hold every bin in `[a, b]`. |
| **Single-position directional bet** | `Call(K)` / `BinaryCall(K)` is one contract. | Must hold every bin `i ≥ K`. |
| **Per-trade proximity reward, trader-chosen** | `Gaussian(c, w)` lets each user pick their own `w`. | The smooth-kernel `W` is market-wide, creator-set. |
| **Belief that *tightens* with information** | `σ²_new = 1/(1/σ² + w/σ_ε²)` is monotone-decreasing. | No σ concept; reserves drift but don't "converge". |
| **Adverse-selection pricing per trade** | `λ |q| σ |∂P/∂μ|` term in spread. | Flat fee only. |
| **Volatility-adjusted pricing per trade** | `η σ · fair` term in spread. | Flat fee only. |
| **Inventory-aware pricing per trade** | `γ |mmShort + q| · fair` term. | Implicit through reserves but not surfaced or controllable. |
| **Live LP NAV mark** | `NAV = cash − E_p[L(θ)]` is computable every trade. | Reserves don't admit a clean mark-to-model. |
| **Mid-life LP withdrawals** | Solvency gate enables safe withdraw. | Possible in principle but harder; mid-life withdraw with 1:1 invariant requires reserves rebalancing. |
| **Adaptive parameters** | `σ_ε`, `s₀`, etc. can be EWMA-updated (V2). | Bin-AMM has no tunables to adapt. |
| **Multi-modal beliefs** | V2 mixture model. | No belief at all. |
| **Leverage / shorting** (V3) | Margin engine on top of the cash account. | Would break the 1:1 invariant. |
| **MM hedging** (V3) | MM takes its own positions to flatten `L(θ)`. | No `L(θ)` concept. |
| **Dispute resolution** | Oracle row, optional voting (V2). | Possible but not built; on-chain dispute would need new instructions. |
| **Capacity scaling on demand** | LP deposit raises gate. | Liquidity is set at creation + LP deposit, but no gate to "unlock". |

### 2.2 Things Bin-AMM can do that BMM cannot (or wouldn't naturally)

| Feature | Why Bin-AMM can | Why BMM can't / wouldn't |
|---|---|---|
| **Provable on-chain solvency** | `Σ winning_tokens ≤ M`, structurally. No model assumption. | BMM solvency is statistical (`cash ≥ 1.2·Reserve` is a probabilistic guarantee under the belief model). If reality leaves the belief's 99% CI, the MM can be insolvent. |
| **No capacity gating** | Always-on; trades never rejected for "market full". | BMM's gate is intrinsic to the underwriter design. Removing it would require infinite capital. |
| **Trustless price quote** | The on-chain math is the price. Anyone can recompute. | BMM price depends on belief + spread + inventory; not deterministically reproducible without the full state. |
| **Bounded LP loss = deposit** | Invariant prevents LPs from owing more than `M`. | BMM LPs are bounded by `cash`, but the *risk model* allows scenarios where cash → 0 if the belief is badly wrong. |
| **Trivial market creation** | Two parameters that matter (`N`, `W`) + initial reserves. | BMM needs ~12 tunables to behave well per market. |
| **Predictable per-trade cost** | Flat `trade_fee_bps`. | BMM spread varies with inventory, σ, contract type, size. |
| **Easy multi-creator markets at scale** | Each market is self-contained, on-chain, no operator. | BMM markets need an operator (the trade engine) to be live. |
| **Order-of-magnitude lower trading fees** | 30 bps default vs 100+ bps spread. | The BMM spread is the LP's income channel; reducing it gates LP profitability. |
| **Composability with other on-chain programs** | Anchor IDL, CPI calls, etc. | BMM is a Web2 API. |

---

## 3. Extensibility — how far can each go?

### 3.1 Bin-AMM ceiling

Bin-AMM is **architecturally near-complete**. The interesting moves are:

| Possible extension | Effort | Payoff |
|---|---|---|
| Increase `MAX_BINS` past 256 | Medium (CU cliff + account size). | Sub-bin precision. Diminishing returns; even at `N=1024` it's not "continuous". |
| Multi-mint vault (cross-collateral) | Medium. | UX improvement, no model change. |
| Multi-creator markets, oracle composition | Medium. | Already mostly there. |
| Smooth-kernel variants (Gaussian, Epanechnikov instead of triangular) | Small. | Marginal payoff curve shape change. |
| Discretized parametric *display* (compute a `(μ, σ)` from reserves for UI) | Small. | Cosmetic — doesn't change behaviour. |
| **Trader-chosen kernel width per claim** | Medium-large. Requires a per-position `W` and a renormalization rule that preserves solvency. | Would close a major BMM gap, but at a real complexity cost. |
| **LP mid-life withdraw** | Large. Requires reserves rebalancing logic that preserves invariant + 1:1 settle. | Useful for LPs; structurally awkward. |
| **Range / Call / Put contracts** | Very large. Would require a separate contract-position type orthogonal to bin tokens, with its own settlement logic. At that point you're building a hybrid. | Would meaningfully close the expressivity gap. |
| **Belief / learning** | Out of scope. Bin-AMM has no place to put a learning rule that doesn't break the invariant. | n/a |

The dial-up ceiling on Bin-AMM is **expressivity** (single-position
range/directional bets) and **precision** (sub-bin). After ~`N=200`, further
bin growth is cost-inefficient. There's no path that lets Bin-AMM "learn" or
"adapt to volatility" without becoming a different model.

### 3.2 BMM ceiling

BMM is **architecturally mid-life**: V1 shipped, V2 and V3 are scoped and
designed. The remaining headroom is large.

| Documented extension | Phase | Payoff |
|---|---|---|
| **Mixture-of-Gaussians belief** | V2-1 | Bimodal markets ("will the deal close?" with two distinct outcomes). |
| **Student-t belief** | V2 | Fat-tailed markets (resilience to outliers / manipulation). |
| **Adaptive σ_ε (EWMA on signal error)** | V2 | Self-tuning: when signals are reliable, learning speeds up; when noisy, it slows. |
| **Regime-scaled spread** | V2 | Volatility regimes auto-widen spread without manual config. |
| **Dispute resolution / multi-oracle** | V2 | Higher-trust oracles for high-value markets. |
| **Leverage / margin / shorting** | V3 | Capital-efficient bets; users can short overpriced contracts. |
| **Liquidation engine** | V3 | Enables leverage safely. |
| **Insurance fund** | V3 | Backstop for bankruptcy under negative payoffs. |
| **MM hedging** | V3-4 | The MM takes offsetting positions to flatten `L(θ)`, cuts reserve dramatically, eliminates the capacity gate's frequent triggers. |
| **Multi-modal UI / composer** | V2 | Users interact with the bimodal belief directly. |
| **Sharding / read replicas** | V2 | Scale beyond single-leader. |
| **General parametric belief families** (`multi model/` track) | G0–G6 | Arbitrary parametric distributions behind the `BeliefModel` interface — beta, gamma, log-normal, etc. |
| **Non-parametric belief** | Not scoped | Would require kernel density / particle filter — large rewrite, but possible. |

There are also unscoped but realistic directions:
- **Cross-market correlations** (the MM can use BTC market belief to inform
  ETH market — reduces effective `Reserve` across the book).
- **External hedging** (the `ExternalHedgeProvider` interface stub in V3-4).
- **On-chain BMM** — port the engine to Solana. Hard but not impossible
  (the math is fixed-point friendly; the heavy parts are `Φ` and Monte Carlo,
  both replaceable with lookup tables / deterministic alternatives).

### 3.3 Where each model has "no answer"

**Bin-AMM has no answer to:**
- True continuous resolution (sub-bin).
- Learning / converging belief from flow.
- Pricing that respects inventory / adverse selection / volatility.
- Single-position complex contracts.
- Mid-life LP flexibility.
- Leverage / shorting.

**BMM has no answer to:**
- On-chain / trustless execution (Web2 by design).
- Provable solvency without a statistical model.
- Removing the capacity gate while staying 1× cash-collateralized.
- Theoretically-clean signal extraction (it's heuristic and stays heuristic).
- Operating without a trusted engine operator.

---

## 4. The trade-off matrix

| Axis | **Bin-AMM is better at** | **BMM is better at** |
|---|---|---|
| Trustlessness | ✓ on-chain, provable | ✗ Web2 operator |
| Solvency guarantee | ✓ structural | △ statistical (99% VaR) |
| Outcome precision | ✗ bin-grid | ✓ true continuous |
| Expressivity (contract types) | ✗ bin tokens only | ✓ Call/Put/Spread/Gaussian as one position |
| Trader fees | ✓ flat 30 bps | ✗ 100+ bps spread |
| LP income predictability | △ flat fee + residual at resolve | ✓ continuous spread + mark-to-model NAV |
| LP capital flexibility | ✗ locked till resolve | ✓ mid-life withdraw |
| Capacity scaling | △ fixed at create + LP deposit | ✓ explicit gate + LP onboarding loop |
| Capacity rejection (UX) | ✓ never rejects | ✗ "no-buy band" when book is heavy |
| Operational simplicity | ✓ 2 tunables | ✗ ~12 tunables |
| Information learning | ✗ none | ✓ Bayesian update |
| Future ceiling | △ near saturated | ✓ V2 + V3 + multi-model roadmap |
| Composability with DeFi | ✓ Anchor IDL, CPI | ✗ REST/WS |
| Manipulation resistance | ✓ math is the math | △ heuristic signal can be gamed (but tunable) |
| Multi-modal markets | ✗ no belief | ✓ V2 mixture |
| Leverage / shorting | ✗ breaks invariant | ✓ V3 |

---

## 5. One-page mental model

Think of the two models as occupying opposite corners of a 2×2:

```
                Trustless / On-chain                Trusted Operator / Web2
                ┌────────────────────────┐         ┌────────────────────────┐
Bounded         │                        │         │                        │
solvency,       │     Bin-AMM            │         │   (this corner is      │
discrete        │                        │         │    LMSR-style          │
outcomes        │                        │         │    on-chain markets    │
                │                        │         │    like Polymarket)    │
                └────────────────────────┘         └────────────────────────┘
                ┌────────────────────────┐         ┌────────────────────────┐
Statistical     │                        │         │                        │
solvency,       │     (this corner is    │         │     BMM                │
continuous      │      hard — there's    │         │                        │
outcomes,       │      no on-chain BMM   │         │     V2 / V3 lives      │
learning        │      shipped at scale) │         │     here too.          │
                └────────────────────────┘         └────────────────────────┘
```

Bin-AMM trades expressivity and learning for trustlessness and structural
solvency. BMM trades trustlessness for expressivity, learning, leverage, and
a far longer roadmap. There is no obvious bridge between the corners; they
are different products that look alike from the user's "bet on a number"
view but have nothing in common underneath.

The right question isn't "which is better" — it's **"which corner do you
want to be in?"** Bin-AMM if trustlessness is a hard requirement; BMM if
you're willing to trust an operator in exchange for an order of magnitude
more product surface area.
