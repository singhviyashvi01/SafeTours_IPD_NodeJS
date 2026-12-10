"""
Check the factor weights with AHP (Analytic Hierarchy Process).

    .venv\\Scripts\\python ahp.py

The team answers, for each pair of factors, "how many times more important is the first than the
second?" (1 = equal, 3 = moderately, 5 = strongly, 9 = extremely; use a fraction such as 1/3 when
the second matters more). The script turns the answers into weights and says whether they are
consistent (consistency ratio under 0.10).

This only REPORTS. It does not change any weight: the weights in score_engine.py stay as they are
until the team decides otherwise.

PAIRS starts with the ratios of today's weights. Replace them with the team's own judgements.
"""

from score_engine import WEIGHTS

FACTORS = list(WEIGHTS)
RANDOM_INDEX = {1: 0.0, 2: 0.0, 3: 0.58, 4: 0.90, 5: 1.12, 6: 1.24, 7: 1.32, 8: 1.41, 9: 1.45}

PAIRS = {(a, b): WEIGHTS[a] / WEIGHTS[b] for i, a in enumerate(FACTORS) for b in FACTORS[i + 1:]}


def weigh(factors: list, pairs: dict) -> tuple:
    """(weights by factor, consistency ratio), by power iteration on the comparison matrix."""
    n = len(factors)
    matrix = [[1.0] * n for _ in range(n)]
    for i, a in enumerate(factors):
        for j, b in enumerate(factors):
            if i < j:
                value = pairs[(a, b)]
                matrix[i][j], matrix[j][i] = value, 1.0 / value

    weights = [1.0 / n] * n
    for _ in range(100):
        product = [sum(matrix[i][j] * weights[j] for j in range(n)) for i in range(n)]
        total = sum(product)
        weights = [p / total for p in product]
    largest = sum(sum(matrix[i][j] * weights[j] for j in range(n)) / weights[i] for i in range(n)) / n
    ratio = 0.0 if n < 3 else max(0.0, (largest - n) / (n - 1)) / RANDOM_INDEX[n]
    return dict(zip(factors, weights)), ratio


def main():
    weights, ratio = weigh(FACTORS, PAIRS)
    print(f"{'Factor':20}{'In use':>8}{'AHP':>8}")
    for f in FACTORS:
        print(f"{f:20}{WEIGHTS[f]:8.1%}{weights[f]:8.1%}")
    verdict = "consistent" if ratio < 0.10 else "NOT consistent: revisit the answers"
    print(f"\nConsistency ratio {ratio:.3f} ({verdict}).")


if __name__ == "__main__":
    main()
