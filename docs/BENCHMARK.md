[← Back to README](../README.md) · **English** · [简体中文](BENCHMARK.zh-CN.md)

# Production Before / After Benchmark & Audit Report

This report audits **real production gateway logs** from a live Magpie multi-account deployment before and after enabling `magpie-mihomo-proxy` (per-account distinct verified exit-IP routing over a standalone `mihomo` gateway bound to a physical NIC).

All account emails, private subscription hostnames, and public exit IP addresses have been anonymized.

---

## 1. Test Environment & Dataset

| Item | Before (`Baseline`) | After (`magpie-mihomo-proxy`) |
| --- | --- | --- |
| **Window (UTC+8)** | `2026-12-11 23:23` – `2026-12-13 22:57` (**47.5h**) | `2026-12-13 23:02` – `2026-12-14 11:07` (**12.1h**) |
| **Cutover Timestamp** | — | `2026-12-13 23:02:31` (20-account bindings written) |
| **Outbound Path** | Shared system TUN (`198.18.0.x`) / single shared proxy exit | Standalone `mihomo` gateway (`127.0.0.1:18280`) bound to physical `WLAN` NIC, isolated DNS |
| **Node / IP Pool** | Single shared exit for all 20 Codex accounts | 61 raw nodes deduplicated into **40 verified unique public IPs** (`1` exit IP per account) |
| **Dataset Scope** | `usage.jsonl` (`16,312` total gateway records; **`10,459`** Codex non-probe attempts across `4,520+` logical requests), `traffic.json` (`1,167.6 MB` forwarded after cutover: `710.7 MB` up / `456.9 MB` down), and `failover-log.json` | ← |

> [!NOTE]
> Magpie dispatches retries across accounts under a shared logical `route_id` when an upstream attempt fails (e.g., HTTP `529`, `401`, `502`). Evaluating **both** per-attempt rates and per-`route_id` final completion / retry depth is essential to measure real user-facing reliability.

---

## 2. Executive Summary: Immediate Cutover (`2h Before` vs `2h After`)

Comparing the **2 hours immediately before cutover** (`12-13 21:00–23:02`, when upstream `529` overload peaked) with the **2 hours immediately after** (`12-13 23:02–01:02`):

| Metric (Codex real requests) | 2h Before (`21:00–23:02`) | 2h After (`23:02–01:02`) | Delta |
| --- | ---: | ---: | --- |
| Raw attempts → Completed requests (`route_id`) | `383` attempts → `69` requests | `345` attempts → `192` requests | **×2.8** throughput on similar attempt volume |
| Single-attempt **`529` overload rate** | **81.2%** (`21:00` peak **84.1%**) | **44.6%** | **-36.6 pp** (nearly halved) |
| Single-attempt direct `200 OK` rate | 15.7% | **53.9%** | **×3.4** |
| **User-visible final `200 OK` rate** (per `route_id`) | 87.0% (`3` died of `529`) | **96.9%** (`1` died of `529`) | **+9.9 pp** |
| **Average attempts per logical request** | **5.55** (`21:00` hit `6.00`) | **1.80** | **-67.6%** retry overhead |
| Retry depth (`p90` / max consecutive attempts) | `p90 = 11` / max **24** | `p90 = 3` / max **7** | Eliminated `10–24` retry storms |

---

## 3. Same Time-of-Day & High-Load Window Comparison (`route_id` Retry Chains)

Tracking complete `route_id` chains (from initial attempt through Magpie cross-account handoff until final `200 OK` or failure):

| Window | Single-Attempt `529` | **Final User `200 OK`** | Fatal `529` Loss (`all-529`) | Avg Attempts when `529` Hit | Max `529` Streak | Streaks `≥ 5` | Requests Needing `≥ 10` Attempts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Yesterday Same Time-of-Day** (`12-12 23:02–12-13 11:07`) | 23.7% | 97.97% | `2 / 2,316` (0.09%) | 3.44 | 16 | 28 | 1 (max 10) |
| **Yesterday High-Load Window** (`12-13 11:07–23:02`) | 43.6% | 95.84% | `13 / 1,178` (1.10%) | 3.85 | 24 | 56 | **45** (max 24) |
| **After Plugin (`12-13 23:02–12-14 11:07`)** | 32.6% | **98.80%** | `1 / 917` (0.11%) | **2.82** | **10** | **13** | **1** (max 11) |

- **Post-midnight comparison**: On `12-13 04:00` (before plugin), `529` hit `55.8%` with `2.25` average attempts per request (max `10`). During `12-14 02:00–04:00` (after plugin), `529` dropped to `7.7%–13.7%`, averaging just `1.09–1.16` attempts (max `2–3`), achieving **100.0% final success** for 3 consecutive hours.

---

## 4. Proxy & Account Reliability (Non-529 / Non-Cancel) & Latency

Isolating errors attributable to the **proxy path or account session** (excluding upstream `529` server overload and `499` user/agent cancellations):

| Metric (Codex non-probe, full window) | Before (`47.5h`, `n = 9,097`) | After (`12.1h`, `n = 1,227*`) | Delta |
| --- | ---: | ---: | --- |
| **Effective Proxy + Account Reliability** (`excl. 529 & 499`) | 94.18% (`529` errs) | **99.84%** (`2` errs) | **+5.66 pp** (**-97.2%** error rate) |
| `401 sign-in was revoked` (session/risk lockouts) | **488** (across `18` accounts) | **0** | **-100%** |
| `429 rate_limit` | **14** (across `8` accounts) | **0** | **-100%** |
| `502` network / TUN / proxy drops | **16** (incl. `198.18.0.x` TUN & polluted-IP timeouts) | **2** (`0` TUN/DNS leaks) | TUN & fake-IP errors eliminated |
| **Tail Latency (`p90` / `p95` OK `ms`, incl. generation)** | `36.1s` / `52.2s` | `34.2s` / **`45.8s`** | `-6.4s` on `p95` |
| **Same High-Load Day (`12-13` vs `12-14`)** | `56.8%` raw OK · `p90 = 47.6s` | **`67.9%` raw OK · `p90 = 33.2s`** | **+11.1 pp** raw OK · **`-30%` `p90` latency** |

*\*`1,227` reflects Codex records up to the per-provider cut in `10:43` log snapshot (`1,362` total Codex non-probe records through `11:07` show identical `98.80%` final `200 OK` and `0` `401`/`429` events).*

- Before cutover, logs showed `198.18.0.1 -> 198.18.0.94:443` TUN read drops and connections to unrelated/poisoned IPs (`157.240.15.8:443`, `69.63.186.30:443`). After enabling physical NIC binding (`interface-name`) + isolated public DNS, **zero** TUN or DNS-poisoning failures occurred.

---

## 5. Hourly Transition Timeline (`12-13 20:00` → `12-14 11:00`)

| Hour (UTC+8) | Phase | Attempts | Direct `200` | `529` Rate | `401` | Logical Routes | **Final Route `200`** | Avg Attempts | Max Attempts |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `12-13 20:00` | Before | 227 | 48.5% | 48.9% | 3 | 111 | 99.1% | 2.05 | 13 |
| `12-13 21:00` | Before | 132 | **14.4%** | **84.1%** | 0 | 22 | **86.4%** | **6.00** | **24** |
| `12-13 22:00` | Before | 251 | **16.3%** | **79.7%** | 0 | 47 | **87.2%** | **5.34** | **20** |
| **`12-13 23:02`** | **Cutover** | — | — | — | — | — | — | — | — |
| `12-13 23:00` | **After** | 105 | 51.4% | 46.7% | 0 | 57 | 94.7% | 1.84 | 7 |
| `12-14 00:00` | **After** | 227 | 55.1% | 43.6% | 0 | 128 | 97.7% | 1.77 | 7 |
| `12-14 01:00` | **After** | 241 | 51.9% | 46.9% | 0 | 128 | 97.7% | 1.88 | 7 |
| `12-14 02:00` | **After** | 197 | 86.3% | 13.7% | 0 | 170 | **100.0%** | 1.16 | 3 |
| `12-14 03:00` | **After** | 183 | 91.8% | 7.7% | 0 | 168 | **100.0%** | 1.09 | 3 |
| `12-14 04:00` | **After** | 57 | 91.2% | 8.8% | 0 | 52 | **100.0%** | 1.10 | 2 |
| `12-14 09:00` | **After** | 142 | 53.5% | 45.8% | 0 | 77 | 98.7% | 1.84 | 11 |
| `12-14 10:00` | **After** | 186 | 65.6% | 33.3% | 0 | 123 | 99.2% | 1.51 | 9 |
| `12-14 11:00` | **After** | 24 | 58.3% | 41.7% | 0 | 14 | **100.0%** | 1.71 | 5 |

---

## 6. Why Exit-IP Isolation Reduces `529` Storms (Regional Breakdown)

Grouping the **1,364** post-cutover attempts across the **15 active accounts** by their **verified real exit country** reveals strong exit-bucket affinity:

| Verified Public Exit Country | Attempts | `200 OK` | `529` Overload Rate | Representative Anonymized Exit Nodes |
| --- | ---: | ---: | ---: | --- |
| **Japan (JP)** | 747 | **71.1%** | **28.2%** | `JP-01`: **11.3%**, `JP-05`: **16.9%**, `JP-04`: **22.2%**, `JP-02`: **23.7%**, `JP-08`: **25.2%** |
| **United States (US)** | 617 | 60.9% | **37.9%** | `US-05`: **52.0%**, `SG-labeled / US Exit #5`: **48.2%**, `SG-labeled / US Exit #2`: **37.1%**, `US-03`: **35.8%** |

Two operational insights stand out:
1. **Why per-account IP isolation breaks `529` cascades**: OpenAI `529` responses carry a ~`337s` median `retry-after` and strongly correlate with edge/exit IP buckets. Before the plugin, all 20 accounts shared one exit IP, so Magpie switching accounts repeatedly hit the exact same overloaded bucket (`45` requests needed `10–24` retries). After isolation, Magpie's account handoff simultaneously switches to a **different exit IP & region**, cutting average recovery attempts from `3.85` down to `2.82`.
2. **Why real exit-IP probing beats node labels**: Multiple nodes advertised as "Singapore" actually egress via **United States** public IPs and experienced `37%–48%` `529` rates just like other US exits—only caught because the plugin verifies real public IPs through the gateway itself.

---

## 7. Auto-Failover & Honest Operational Caveats

- **Automatic Failover (`10` events)**: During the first 12 hours, background watchdog probes (`quotaStale` + consecutive service probe failures) automatically migrated `10` stalled bindings away from unreachable SG/JP/US nodes without manual intervention.
- **Caveat 1 — Global Proxy Sync & Domestic Chinese Providers**: During a brief overnight test (`23:02–01:30`), opting into Magpie global proxy sync routed domestic providers (`volcengine`, `amd-cloud`) through overseas proxy exits, causing `502 EOF` / `ECONNRESET` (`volcengine` dropped from `95.9%` to `0%`, then immediately recovered to `97.0%` after `02:00` when global sync was turned off). **Recommendation**: Keep global proxy sync disabled (the default), or explicitly set domestic providers to **Direct** (`直连`) if enabling global sync.
- **Caveat 2 — Unverified-IP Fallback Concentration**: Some auto-failover migrations fell back to a low-latency node whose exit IP had not yet been probed, temporarily concentrating `5` accounts on one fallback exit (`15/20` unique IPs). Running **Test Speed & IP** on all nodes restores full `20/20` exit-IP isolation.
- **Caveat 3 — Observational Dataset Context**: Because `2026-12-12` had very low upstream `529` load (`5.5%`) compared to `12-13`/`12-14` (`31%–44%`), pooling all "before" hours creates a Simpson's paradox in raw single-attempt averages. Matched high-load, immediate-cutover, and `route_id` completion metrics give the accurate picture.
