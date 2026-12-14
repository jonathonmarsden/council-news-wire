"""Every CSS selector in the council configs must compile.

The selector library tightened its rules between major versions and one
council's selector stopped compiling, which only showed up as a failed
scrape in production. Compiling them all here catches that at review time,
including on the next library upgrade.
"""
import glob
import json
import os

import pytest
import soupsieve

STATES_DIR = os.path.join(os.path.dirname(__file__), "..", "states")


def _councils(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if isinstance(data, dict):
        data = data.get("councils", data)
        if isinstance(data, dict):
            data = list(data.values())
    return data


def _selectors(node, key=""):
    """Yield (key, value) for every selector string in a council config."""
    if isinstance(node, dict):
        for k, v in node.items():
            yield from _selectors(v, k)
    elif isinstance(node, list):
        for v in node:
            yield from _selectors(v, key)
    elif isinstance(node, str) and key.endswith("_selector") and node:
        # Some API scrapers reuse link_selector for a URL template such as
        # "https://example.gov.au/news/{slug}"; those are not CSS.
        if "{" not in node:
            yield key, node


def _all_selectors():
    cases = []
    for path in sorted(glob.glob(os.path.join(STATES_DIR, "*", "councils.json"))):
        for council in _councils(path):
            for key, value in _selectors(council):
                cases.append(pytest.param(value, id=f"{council.get('id')}:{key}"))
    return cases


CASES = _all_selectors()


def test_configs_have_selectors():
    assert len(CASES) > 100


@pytest.mark.parametrize("selector", CASES)
def test_selector_compiles(selector):
    soupsieve.compile(selector)

