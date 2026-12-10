# Reading report and news text

## Setup

The language model is too large for GitHub. Download it once on each computer that runs the service
(about 1.1 GB; the service then uses about 1.4 GB of memory):

```
.venv\Scripts\python -m nlp.download_model
```

Model: [mDeBERTa-v3-base-xnli-multilingual-nli-2mil7](https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7)
(MIT licence). It runs locally; no text leaves the computer. The compressed (quantised) version of this
model gave badly wrong answers in our tests, so the full one is used.

`NLP_MODE` in `.env`: `model` (default), `rules` (no language model), `off`.

## How it works

| Text | Method |
|---|---|
| Community report | Word rules with negation (English, Hinglish, Hindi, Marathi). If they find nothing, the model |
| News headline | The existing keyword rules, then the model may remove a match (court case, hoax, old event) |

What a report's text may change is described at the top of `service.py`.

## Results on the test sets

```
.venv\Scripts\python -m nlp.evaluate
```

66 reports and 38 headlines.

| Reports | Direction correct | Topic correct |
|---|---|---|
| Model alone | 35% | 36% |
| Word rules | 82% | 77% |
| Rules, then model (used) | 85% | 77% |

No dangerous report was read as safe. Two harmless ones were read as dangerous.

| News | Real events kept | False alarms |
|---|---|---|
| Keyword rules | 17 of 18 | 10 of 20 |
| Rules, then model (used) | 17 of 18 | 6 of 20 |

**Read these with care.** The examples and the word rules were written by the same author, so the report
figures are likely higher than on real users' text. Add rows written by people who have not seen
`lexicon.py` to `data/reports_test.tsv` and run the command again.

## Limits

- The model adds little for reports. A classifier trained on real labelled reports (about 200) is the
  next step.
- Marathi and Hinglish depend on the word rules.
- Reporter reliability is not yet passed to this service.
