# DekantPM Market Comparison Playground — Smooth-Kernel vs BMM

**[Live Demo](https://pydea-rs.github.io/WinnerTakesAllVsSmoothKernel)**

An interactive browser-based playground that compares **two architecturally
different continuous prediction market designs** side-by-side: a **smooth-kernel
AMM** (the user picks one of **L2-norm**, **LMSR**, or **LS-LMSR**) versus a
**BMM (Bayesian Market Maker)** over a `Gen·exact` belief.

The two engines see the **same** market creation, trades, LP operations, and
resolution, but settle through fundamentally different math:

- **Smooth-Kernel AMM (left)** — deterministic AMM (price = closed-form of trader
  holdings); settlement uses the shared triangular kernel
  `K(i, win, W) = max(0, 1 − |i − win|/(W + 1))` plus a `claimScale` solvency
  guard.
- **BMM (right)** — Bayesian market maker that prices each `GAUSSIAN(c, w)`
  contract as `E_p[payoff] + 4-term spread (base + inventory + adverse +
  volatility)`, learns from each trade via a precision-weighted Bayesian update of
  `(μ, σ)` (shape `[λ₂, λ₃, λ₄]` frozen post-init), and posts a Monte-Carlo
  VaR_α reserve to bound LP loss.

The goal: surface the **architectural** differences (deterministic AMM with
mechanical solvency vs. statistical MM with belief-learning + reserve-gated
solvency) in a hands-on, side-by-side environment.

## Why This Exists

DekantPM ships the smooth-kernel AMM on-chain. This playground keeps that engine
runnable and pairs it against a learning-based alternative — the BMM from
[`continues-bmm`](../continues-bmm/) — so the two market philosophies can be
poked at directly: same inputs, same trades, see different outcomes, learn how
each handles asymmetric information, large trades, drift, and resolution.

## The Two Engines

### Left engine — Smooth-Kernel AMM (user picks the variant)

Shared properties: settlement uses the triangular kernel
`K(i, win, W) = max(0, 1 − |i − win|/(W + 1))` with the solvency scale
`claimScale = min(1, pool / Σ kernel claims)`. The user selects one of three
underlying AMMs at Setup:

**L2-norm (hypersphere)** — the default:
- **Invariant**: `Σ xᵢ² = k²` — trades move reserves along a hypersphere
- **Probability**: `pᵢ = xᵢ / Σ xⱼ` (linear display)
- **Pool / vault**: `k`
- **Liquidity provision**: add/remove scales all reserves proportionally;
  probability distribution is preserved

**LMSR (fixed `b`)**:
- **Cost function**: `C(q; b) = b · ln Σ exp(qᵢ/b)`; a buy of Δq costs
  `C(q + Δq) − C(q)`
- **Probability**: `pᵢ = softmax(qᵢ/b)`
- **Pool / vault**: `C(q; b)` (initial subsidy `b·ln(N)`); chosen so
  `b = liquidity/ln(N)` ⇒ same collateral lock as L2's `k`

**LS-LMSR (liquidity-sensitive, Othman `b = α·ΣQ`)**:
- Liquidity parameter grows with traded volume; `α = sensitivity / (N·ln N)`
- Carries a uniform `seed` so `b > 0` pre-trade; initial seed is collateral-
  matched so the LS market also locks `liquidity` at the uniform start

### Right engine — BMM (Bayesian Market Maker, always present)

A statistical MM over a `Gen·exact` belief. **GAUSSIAN-only contracts** in the
playground (matches the unified `(μ, σ, amount)` trade input).

- **Belief**: max-entropy `exp(−E(u))` with `E(u) = ½λ₂u² + λ₃u³ + λ₄u⁴ + λ₆u⁶`,
  where `u = (θ − μ)/σ` and `λ₆ = 0.004 + 0.06·max(0, −λ₄) + 0.03·|λ₃|` is an
  auto-stabiliser that keeps the belief integrable for any finite λ's.
  - `[λ₂, λ₃, λ₄] = [1, 0, 0]` → near-Gaussian (default).
  - `+λ₃` → skew. `λ₂ < 0` → bimodal. `λ₄ > 0` → thinner tails.
- **Pricing**: closed-form
  `E_p[exp(−(θ−c)²/(2w²))]` when belief is Gaussian; bell-aware composite Simpson
  quadrature for Gen·exact. + a **4-term spread**:
  `base (s₀) + inventory (γ·|mmShort + q|) + adverse-selection (λ·intensity·∂P/∂μ·σ)
   + volatility (η·σ_rel)`.
- **Trade flow**: trader spends `amount` collateral. Engine binary-searches `q`
  such that `(fair + spread).q == net`. mmCash grows by `net`; mmShort grows by
  `q`. Then `bayesUpdateGenExact(belief, signal, weight, cfg)` learns from the
  trade — `μ` shifts toward the signal, `σ` decreases.
- **Solvency**: **reserve gate** instead of a claimScale. Reserve =
  Monte-Carlo VaR_α of post-trade liability `L(θ) = Σ mmShort · payoff(spec, θ)`;
  large withdrawals are rejected when `mmCash − amount < reserve`.
- **Resolution**: at θ*, each lot pays `q · exp(−(θ*−c)²/(2w²))`. LP residual =
  `mmCash − Σ trader gross payouts`.
- **LP**: NAV-based. Pool = `mmCash − E_p[L(θ)]`; adds/removes are at the
  current share-price `pool / totalShares`.

## Features

### Setup Tab
- **Common**: bins / grid resolution `N`, value range, initial liquidity, fees
- **SMK side**: kernel width `W`, variant picker (L2 / LMSR / LS-LMSR), LS-LMSR
  sensitivity
- **BMM side**: initial belief `(μ₀, σ₀, [λ₂, λ₃, λ₄])`, engine params
  (`s₀, γ, λ, η, qMax, qThreshold, reserveAlpha`) under *Advanced*
- Multiple named traders with individual wallet balances

### Trading Tab
- **Unified distribution trade**: `(μ, σ, amount)` routes to BOTH engines. SMK
  treats it as a Gaussian-weighted distribution buy across bins; BMM treats it as
  buying a GAUSSIAN(c=μ, w=σ) contract with `q` solved from the `amount`.
- **Live preview** for both engines (q, fair, spread breakdown, peak payout)
- Side-by-side probability/density charts (split + combined view) with zoom/pan.
  The SMK chart shows bin probabilities (line); the BMM chart shows the belief
  PDF over the outcome range. Combined mode overlays both as densities on the
  same outcome axis.
- Real-time portfolio stats per engine: pool, wallet, holdings/shares,
  E[payout], peak payout, P&L. **BMM extras**: belief μ, belief σ, E[L(θ)],
  reserve (VaR_α), reserve coverage `mmCash / reserve`.
- **Solvency toggle**: caps the peak by the realistic claimScale (SMK) or
  reserve coverage (BMM)

### Liquidity Tab
- Add/remove liquidity for both engines simultaneously
- LP portfolio: share fraction, fee earnings, current value, P&L
- Per-outcome LP payout charts (SMK: kernel-distributed; BMM: cash − Σ payouts)
- LP E[PnL] vs trader-count simulation — runs a synthetic uniform trader stream
  against fresh SMK + BMM engines using the same config as the live market

### Resolve Tab
- Resolve the market at any value within the range
- Kernel visualization showing the triangular payout weights
- Payout analysis chart comparing trader returns across all possible outcomes
- Detailed payout tables: per-trader and per-LP results (gross, fees, P&L)
- Solvency factor and LP residual per engine
- **Stories** (after resolution): generate a full Markdown narrative of the
  market's life — built purely by replaying the recorded action timeline (no AI).
  Four sections: (1) brief narrative of the most impactful actions, (2) final
  tables (config, state, trader/LP payouts), (3) per-user step-by-step stories on
  both engines, (4) AMM comparison — including a **resolution profile** (ASCII
  bar charts of the shared triangular settlement kernel and each engine's final
  belief under it, plus a kernel-captured-belief delta table) and a three-lens
  verdict. Rendered inline as a full (non-scrolling) Markdown preview, with the
  most detailed parts (payout tables, per-player stories, the action-by-action
  table) in collapsible `<details>` sections so the headline reads first. A
  pulsing amber badge flags the story as outdated after a re-resolve. **Save .md**
  writes it out via the browser's Save-As dialog (falling back to a download); the
  saved file keeps the `<details>` collapsibles, which GitHub renders natively

### General
- Dark/light theme toggle
- Configurable display: font size, number format (compact/long), decimal precision
- Save/load market state to localStorage (preserves positions, trades, LP, LMSR `b`)
- Toast notifications for actions and errors

## Tech Stack

- Vanilla HTML/CSS/JS — no build step, no framework
- [Chart.js](https://www.chartjs.org/) for all charts
- [Hammer.js](https://hammerjs.github.io/) + chartjs-plugin-zoom for chart pan/zoom
- Inter font (vendored)
- All dependencies are in `vendor/` — fully self-contained, works offline

## Running It

Serve the directory with any static HTTP server:

```bash
# Python
python3 -m http.server 8765

# Node
npx serve .

# PHP
php -S localhost:8765
```

Then open `http://localhost:8765` in a browser.
Open `test-engines.html` to run the engine unit tests in the browser.

## File Structure

```
comparison/
├── index.html                  # Markup only (tabs, controls, modals)
├── engines/
│   ├── core.js                 # Constants, globalTraders, shared math helpers,
│   │                           # SmoothKernel settlement mixin
│   ├── l2.js                   # L2-norm (hypersphere) engine
│   ├── lmsr.js                 # LMSR engine (plain + LS-LMSR)
│   ├── bmm/
│   │   ├── numerics.js         # phi, Phi, erfc, normInv, seeded Rng
│   │   ├── gen-exact.js        # GenExactBelief — max-entropy exp(-poly)
│   │   ├── config.js           # BMM_DEFAULT_PARAMS + makeEngineConfig
│   │   ├── pricing.js          # priceGaussianPayoff (closed form),
│   │   │                       # expectGaussianBump (bell-aware Simpson)
│   │   ├── signal.js           # extractSignal (GAUSSIAN only)
│   │   ├── bayes.js            # bayesUpdateGenExact (fixed-shape)
│   │   ├── spread.js           # 4-term half-spread breakdown
│   │   ├── solvency.js         # liability, expectedLiability,
│   │   │                       # MC requiredReserve
│   │   └── bmm.js              # BmmMarket — dual-engine surface
│   └── dual.js                 # DualMarket orchestrator (.smk + .bmm)
├── comparison.js               # UI glue (theme, formatting, settings, utils)
├── ui.js                       # Charts (Chart.js), tabs, settings modal,
│                               # stats display
├── setup.js                    # Setup tab: market creation, BMM init,
│                               # SMK variant selector
├── trading.js                  # Trading tab: distribution trading + preview
├── liquidity.js                # Liquidity (LP) tab — handles SMK and BMM LP
├── resolve.js                  # Resolve tab, save/load, payout analysis,
│                               # app init
├── story.js                    # Stories: Markdown renderer + report builder
│                               # (no AI; replays the action timeline)
├── styles.css                  # Theming (dark/light), layout, components
├── test-engines.html           # Standalone engine unit tests
├── REFACTOR_BMM_TASKS.md       # BMM refactor plan + status (current)
├── LMSR_REFACTOR_PLAN.md       # Earlier refactor plan / design decisions
├── vendor/                     # Chart.js, Hammer.js, zoom plugin, Inter font
└── TASKS.md                    # Development task tracker
```

Scripts load in dependency order: `engines/core.js` → `l2.js` → `lmsr.js` →
`bmm/{numerics,gen-exact,config,pricing,signal,bayes,spread,solvency,bmm}.js` →
`dual.js` → `comparison.js` → `story.js` → `ui.js` → `setup.js` → `trading.js` →
`liquidity.js` → `resolve.js` (which holds app init). All share one global scope;
HTML wires events via inline `onclick`/`oninput` handlers. No build step — plain
`<script>` tags.

The BMM math layer (everything under `engines/bmm/` except `bmm.js` itself) is a
faithful vanilla-JS port of the relevant slices of
`continues-bmm/packages/core/src/`. See `REFACTOR_BMM_TASKS.md` for the full
phase plan and the math-correctness checklist.
