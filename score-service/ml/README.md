# Learned risk model and MSTL crowd baseline

**All data in `data/` is mock.** The results below show that the code works. They are not findings about
Mumbai.

## Commands (from `score-service/`)

```
.venv\Scripts\python ml\train.py           # train the model, writes ml/model/
.venv\Scripts\python ml\evaluate_mstl.py   # MSTL against the weekly median (about 3 minutes)
.venv\Scripts\python scenarios.py          # 16 situations: learned model and rules
.venv\Scripts\python -m unittest discover -s tests
```

`RISK_MODEL=rules` in `.env` switches the learned model off.

A crowd that is only guessed from the surroundings gets half weight, and an unknown one none: the
model's answer is then averaged over the crowd levels seen in training.

## Gradient boosting (`train.py`)

Pairwise LightGBM, monotonic, 5 models bootstrapped over raters. Tested only on raters not used for
training (2,500 comparisons, 100 raters):

| Method | Accuracy |
|---|---|
| Plain weighted mean | 74.6% |
| Hand-set rules | 77.4% |
| Logistic regression (Bradley-Terry) | 78.7% |
| Gradient boosting | 78.2% |

The mock raters follow a nearly linear rule, so logistic regression does as well as boosting. About
80% is the most any model can reach here.

## MSTL (`evaluate_mstl.py`)

12 stations, walking forward through 2025, both methods held to 5% false alarms:

| | Weekly median | MSTL |
|---|---|---|
| Prediction error | 10.4% | 10.6% |
| Surges found | 98% | 100% |
| Disruptions found | 86% | 75% |
| Slow build-ups found | 13% | 14% |

CUSUM on top of MSTL finds 50% of slow build-up hours at 5.8% false alarms, on six stations that were
not used to choose its settings. The other MSTL settings were chosen by trying variants on three of the
first six stations; the table above covers all 12.

## Night-time alarms

On mock data the learned model is much more alarmed at night than the hand-set rules, mostly when the
crowd is unknown. This reflects assumptions in the mock data. Check it against real answers.

## Using real data

Replace the files in `data/` with real answers and counts in the same columns, then run the commands
again.
