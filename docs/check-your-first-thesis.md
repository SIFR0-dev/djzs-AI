---
description: >-
  Five steps in a browser, from a blank box to a verdict you can act on. Free,
  three checks a day, no wallet.
---

# Check your first thesis

Trading the narrative? Check your thesis before you trade it. This page walks through one full check on [djzs.ai](https://djzs.ai), from the empty box to the fix.

It is free: three checks a day, no wallet. Nothing to install.

## The whole check at a glance

```mermaid
flowchart TD
    A[Pick the kind of trade] --> B[Write the thesis]
    B --> C[Press Check it]
    C --> D{PASS, WAIT or FAIL}
    D --> E[Read the reasons and the fixes]
    E --> F[Edit the thesis]
    F -->|Check again| C
```

## The five steps

{% stepper %}
{% step %}
### Pick the kind of trade

Open [djzs.ai](https://djzs.ai). The thesis box sits right under the headline. Pick one of the two tabs:

* **Prediction market**
* **Perp or spot trade**

One rule before you type, in the page's own words: "The headline is not the market's rule. Name the venue and the question."
{% endstep %}

{% step %}
### Write the thesis

Write your thesis in plain words. Tap **What a complete thesis includes** to see the list. It names four things:

1. **The market's own terms:** the question, the date it settles, and the source that settles it.
2. **Your odds and where they come from:** the number, a source someone else can check (a dataset, an official source or your own math), and the date you read it.
3. **What would prove you wrong:** the specific event, before the market settles.
4. **Why the market is wrong.** "Everyone agrees" is not a reason. This one is advice; it never changes the verdict.

No thesis yet? Start from one of the markets listed under the box. They change with the news.
{% endstep %}

{% step %}
### Press Check it

Press **Check it**. Three free checks a day.
{% endstep %}

{% step %}
### Read the answer

You get one of three words: **PASS**, **WAIT** or **FAIL**. Under it, the reasons in plain words. Every reason comes with a fix. For a prediction market, the page also shows the rule the market pays on.

What each word means is on the [Verdicts](concepts/verdicts.md) page.
{% endstep %}

{% step %}
### Fix it, then check again

Edit the thesis, then press **Check again**.

{% hint style="warning" %}
Fixing a reason clears its flag. It does not make the trade good.
{% endhint %}
{% endstep %}
{% endstepper %}

## A worked example

This is the home page's own sample, "Betting the headline", on a real market. It was checked on 2026-11-29. The sample on the home page changes with the news, so the one you see there may be different.

**The narrative**

> Everyone knows the Fed is hiking, so this is free money.

**The thesis, as written**

> Kalshi, will the Federal Reserve hike rates by 25bps at their December 2026 meeting? Buying YES at 94 cents. Polymarket traders put 95% odds on a December rate hike and core PCE inflation came in at 3.3% for October. Everyone knows the Fed is hiking, so this is free money. My odds are 99 in 100. That number is just my feel. The market has it at 94 cents. Loading up.

**The answer: FAIL. Do not place this.**

| Reason                   | The fix                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| No way to be wrong       | Write the specific event that would prove you wrong before the market settles.                                     |
| Off the market's terms   | Argue the market's own terms: the date it resolves, its threshold or definition, and the source that settles it.   |
| Odds with no source      | Back the claim with something checkable: a dataset, an official source or your own math, and the date you read it. |
| Agreement is not an edge | Say why the market is wrong. This one is advice: it never changes the verdict.                                     |

**The rule the market pays on**

> Kalshi's rule for this market: YES only if the Federal Reserve does a hike of 25bps on December 9, 2026. The outcomes are mutually exclusive, so a 50-basis-point hike resolves this market to No.

The thesis says "the Fed is hiking". The rule pays YES only on a hike of 25bps on December 9, 2026. The headline is not the market's rule.

{% hint style="info" %}
A sample, not a recommendation. Every verdict is the gate's.
{% endhint %}

## Where to go next

* **Have a question?** Ask the presenter live at [djzs.ai/present](https://djzs.ai/present).
* **Calling it from code or an agent?** See the [Quickstart](quickstart.md).
* **Want to know how the answer is made?** See [Verdicts](concepts/verdicts.md) and [Rulesets](concepts/rulesets.md).

Audit before act.
