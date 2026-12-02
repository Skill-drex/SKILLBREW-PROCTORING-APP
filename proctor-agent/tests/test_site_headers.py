"""Extra headers from a named dev build of the app (SB_SITE_HEADERS) go to that site's hosts only."""
import json

import ingest_client

ENV = {"SB_SITE_HEADERS": json.dumps([{"domains": ["skillbrew.io"], "headers": {"CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "s"}}])}


def test_headers_for_the_site_and_its_subdomains():
    assert ingest_client.site_headers("https://skillbrew.io/api/v1/x/", ENV) == {"CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "s"}
    assert ingest_client.site_headers("https://api.skillbrew.io/x", ENV)["CF-Access-Client-Id"] == "id"


def test_never_for_another_host():
    for url in ("https://skillbrew.ai/api/", "https://evil-skillbrew.io/", "https://skillbrew.io.evil.com/", "http://127.0.0.1:8000/"):
        assert ingest_client.site_headers(url, ENV) == {}, url


def test_nothing_without_or_with_a_bad_setting():
    assert ingest_client.site_headers("https://skillbrew.io/", {}) == {}
    assert ingest_client.site_headers("https://skillbrew.io/", {"SB_SITE_HEADERS": "not json"}) == {}
    assert ingest_client.site_headers("https://skillbrew.io/", {"SB_SITE_HEADERS": json.dumps({"a": 1})}) == {}
