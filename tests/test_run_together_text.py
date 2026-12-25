"""A teaser's lines must not be run together, and a media release's label,
date line and repeated headline must not lead a post.

Seen on a real post: "MEDIA RELEASEDate: 23 December 2026Council appoints
Richard Dodson to CEOMayor Allan Aughey OAM, has announced the appointment..."
"""
import os
import sys

from bs4 import BeautifulSoup

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from core.poster import _first_sentence, _strip_release_header
from core.scrapers.base import element_text

TITLE = "Council appoints Richard Dodson to CEO"
STORY = ("Mayor Allan Aughey OAM, has announced the appointment of its new Chief "
         "Executive Officer, Mr Richard Dodson, following a national search.")


def el(html):
    return BeautifulSoup(html, "html.parser")


def test_lines_on_the_page_are_separate_words():
    teaser = el(f"<div class='t'><strong>MEDIA RELEASE</strong><br>Date: 23 December 2026<br/>"
                f"<h3>{TITLE}</h3><p>{STORY}</p></div>")
    assert element_text(teaser) == f"MEDIA RELEASE Date: 23 December 2026 {TITLE} {STORY}"


def test_inline_markup_does_not_split_a_word_or_push_punctuation_away():
    assert element_text(el("<p><b>C</b>ouncil <em>meets</em>, then <a href='#'>votes</a>.</p>")) == "Council meets, then votes."
    assert element_text(el("<p>One<span>Two</span></p>")) == "OneTwo"


def test_whitespace_comments_and_nothing():
    assert element_text(el("<p>  A\n\n  B <!-- hidden -->\tC </p>")) == "A B C"
    assert element_text(None) == ""
    assert element_text("  plain   text ") == "plain text"


def test_table_cells_and_list_items_are_separate():
    assert element_text(el("<ul><li>One</li><li>Two</li></ul>")) == "One Two"
    assert element_text(el("<table><tr><td>A</td><td>B</td></tr></table>")) == "A B"


def test_release_header_is_dropped_and_the_story_leads():
    text = f"MEDIA RELEASE Date: 23 December 2026 {TITLE} {STORY}"
    assert _strip_release_header(text, TITLE) == STORY
    assert _first_sentence(_strip_release_header(text, TITLE)) == STORY


def test_header_forms():
    for head in ("Media Release: ", "PRESS RELEASE - ", "For immediate release ", "23 December 2026 ",
                 "Tuesday, 23 December 2026 - ", "Published: 23/12/2026 ", "MEDIA STATEMENT | "):
        assert _strip_release_header(head + STORY, TITLE) == STORY, head


def test_text_without_a_header_is_untouched():
    for text in (STORY, "Media releases are published every Tuesday by the council.",
                 "23 residents attended the meeting on Tuesday night in the town hall.",
                 "Date palms along the foreshore will be pruned next week by contractors."):
        assert _strip_release_header(text, TITLE) == text


def test_headline_is_only_cut_where_it_ends():
    assert _strip_release_header("Council meetings move to Tuesdays from next month.", "Council meet") \
        == "Council meetings move to Tuesdays from next month."
    assert _strip_release_header(f"{TITLE}: {STORY}", TITLE) == STORY


def test_nothing_left_is_none():
    assert _strip_release_header(f"MEDIA RELEASE Date: 23 December 2026 {TITLE}", TITLE) is None
    assert _strip_release_header(None, TITLE) is None
    assert _strip_release_header("", TITLE) == ""


# ---- teasers the site itself has joined (the LGA SA platform) -----------------

from core.scrapers.custom import separate_joined_lines  # noqa: E402
from core.utils import repair_entities  # noqa: E402

# As served by the council's listing page, 25 December 2026.
SERVED = ("MEDIA RELEASEDate: 23 December 2026Council appoints Richard Dodson to CEOMayor Allan Aughey OAM, "
          "has announced the appointment of its new Chief Executive Officer, Mr Richard Dodson, following the "
          "decision of Council.&ldquo Mr Dodson has been")


def test_the_real_teaser_is_put_right_and_the_story_leads():
    fixed = separate_joined_lines(SERVED)
    assert fixed.startswith("MEDIA RELEASE Date: 23 December 2026 Council appoints Richard Dodson to CEO Mayor Allan Aughey OAM,")
    lede = _first_sentence(_strip_release_header(repair_entities(fixed), TITLE))
    assert lede == ("Mayor Allan Aughey OAM, has announced the appointment of its new Chief Executive Officer, "
                    "Mr Richard Dodson, following the decision of Council.")


def test_other_teasers_from_the_same_page():
    assert separate_joined_lines("MEDIA RELEASECouncil backs 12 community projects through asset grantsTwelve local projects") \
        == "MEDIA RELEASE Council backs 12 community projects through asset grants Twelve local projects"
    untouched = "With the Christmas holiday period approaching, construction works on Vandeleur Road will be taking a short break."
    assert separate_joined_lines(untouched) == untouched


def test_names_with_a_capital_inside_are_left_whole():
    for name in ("McLaren Vale", "MacKillop", "DeGaris", "LeFevre", "YouTube", "LinkedIn", "PayPal", "eNews", "iPhone",
                 "WhatsApp", "PlanSA", "ServiceSA", "FitzGerald", "PowerPoint", "CEOs", "MPs", "OAM", "3D", "5G",
                 "NAIDOC Week", "ANZAC Day", "the SA Government", "$80,000", "COVID-19"):
        text = f"Residents asked about {name} at the meeting."
        assert separate_joined_lines(text) == text, name


def test_nothing_in_nothing_out():
    assert separate_joined_lines(None) is None
    assert separate_joined_lines("") == ""
