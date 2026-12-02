"""Only critical alerts ping, and only the owner."""
import discord_logger
from discord_logger import mention_fields


def test_ordinary_message_pings_nobody():
    assert mention_fields(False, "111111111111111111") == {"allowed_mentions": {"parse": []}}


def test_critical_message_pings_only_the_owner():
    assert mention_fields(True, "111111111111111111") == {
        "content": "<@111111111111111111>", "allowed_mentions": {"users": ["111111111111111111"]}}


def test_missing_or_malformed_id_pings_nobody():
    for bad in ("", "@everyone", "12ab", "1" * 40):
        assert mention_fields(True, bad) == {"allowed_mentions": {"parse": []}}


def test_embed_text_cannot_ping(monkeypatch):
    sent = {}
    monkeypatch.setattr(discord_logger, "_send_webhook", lambda url, data: sent.update(data) or True)
    monkeypatch.setenv("DISCORD_MENTION_USER_ID", "111111111111111111")
    discord_logger.send_discord_embed("https://example.invalid/hook", {"description": "@everyone <@222222222222222222>"})
    assert sent["allowed_mentions"] == {"parse": []} and "content" not in sent
    discord_logger.send_discord_embed("https://example.invalid/hook", {"description": "host down"}, mention=True)
    assert sent["allowed_mentions"] == {"users": ["111111111111111111"]}
