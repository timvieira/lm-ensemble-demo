"""SMC in the Space's sampler (space/ensemble_lib.py: ensemble_sample with smc=...), on the toy tokenizer and model
of tests/test_sampler_toy.py, where every complete outcome can be listed. Run: python3 tests/test_smc_toy.py (needs
torch and numpy).

Checked:
  1. without resampling (threshold 0) each particle's final log-weight is exactly log φ_τ(y) − log r(y), the
     importance weight: the ψ / r updates telescope;
  2. every particle, resampled or not, is one of the reference's outcomes with that outcome's logpA, logpB and
     logr (resampling copies a particle's whole state, its text, scores and cache);
  3. log Ẑ is unbiased in Ẑ: over many runs, the mean of exp(log Ẑ) matches Z = Σ_y φ_τ(y), computed exactly, for
     several targets, thresholds and both resampling schemes.
"""
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "space"))
from test_sampler_toy import MODEL, TOK, reference  # noqa: E402
from ensemble_lib import ensemble_sample  # noqa: E402

PROP = {"tau": 0.0, "wA": 0.5, "weights": "prefix", "Tprime": 1.0}
L = 3


def log_phi(la, lb, tau):
    if tau == 0.0:
        return 0.5 * (la + lb)
    if math.isinf(tau):
        return max(la, lb) if tau > 0 else min(la, lb)
    return (np.logaddexp(tau * la, tau * lb) - math.log(2)) / tau


def exact_Z(tau):
    ref = reference(PROP)
    return sum(math.exp(log_phi(a, b, tau)) for a, b, _, _ in ref.values()), ref


def run(tau, n, seed, threshold, resampling="systematic"):
    trace = {}
    S = ensemble_sample(TOK, MODEL, "pa", "pb", n, PROP, max_new_tokens=L, seed=seed,
                        smc={"tau": tau, "threshold": threshold, "resampling": resampling}, trace=trace)
    return S, trace


def test_without_resampling_the_weights_are_importance_weights():
    for tau in (0.0, -1.0, -math.inf, 1.0):
        S, trace = run(tau, 30, 1, 0.0)
        assert not any(st["resampled"] for st in trace["steps"])
        worst = max(abs(s["logw"] - (log_phi(s["logpA"], s["logpB"], tau) - s["logr"])) for s in S)
        assert worst < 1e-6, (tau, worst)


def test_particles_keep_their_own_state():
    _, ref = exact_Z(0.0)
    for tau, thr, rs in ((-math.inf, 1.0, "systematic"), (-1.0, 0.9, "multinomial")):
        S, trace = run(tau, 40, 3, thr, rs)
        assert any(st["resampled"] for st in trace["steps"]), "the test needs resampling to happen"
        for s in S:
            r = ref[tuple(s["ids"])]
            assert max(abs(s["logpA"] - r[0]), abs(s["logpB"] - r[1]), abs(s["logr"] - r[2])) < 1e-4


def test_Z_hat_is_unbiased():
    for tau, thr, rs in ((-math.inf, 1.0, "systematic"), (-1.0, 0.5, "multinomial"), (1.0, 1.0, "systematic")):
        Z, _ = exact_Z(tau)
        zs = []
        for seed in range(400):
            _, trace = run(tau, 8, seed, thr, rs)
            zs.append(math.exp(trace["logZ"]))
        m, se = float(np.mean(zs)), float(np.std(zs) / math.sqrt(len(zs)))
        print(f"  τ {tau:5}: Z {Z:.5f}, mean Ẑ {m:.5f} ± {se:.5f} ({rs}, threshold {thr})")
        assert abs(m - Z) < 4 * se + 1e-9, (tau, Z, m, se)


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            print(name)
            f()
    print("all passed")
