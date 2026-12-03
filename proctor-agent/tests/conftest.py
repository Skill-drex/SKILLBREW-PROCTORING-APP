"""Safety net: no test may read or write this machine's real install record (install.json under the user's
Application Support / LOCALAPPDATA / XDG state directory). Every test gets a throwaway state directory; tests that
patch record_path themselves still win, because their patch is applied inside this one."""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import install_state  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated_install_state(tmp_path, monkeypatch):
    monkeypatch.setattr(install_state, "state_dir", lambda: str(tmp_path / "proctor-state"))
    yield


@pytest.fixture(autouse=True)
def _fresh_front_app_cache():
    """Each test starts without the front-app details another test's fake macOS left behind."""
    import focus_guard

    focus_guard._FRONT_CACHE.clear()
    yield
