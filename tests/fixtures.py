"""Synthetic login and capability frames for the production client bridge."""

from collections import Counter

from hoyo_roster.client import ClientSession
from hoyo_roster.models import PAGE_GAMES

UID_A = "123456789"
UID_B = "987654321"


class FakePort:
    def __init__(self, *, authenticated=True, source_reader=True, source_names=None):
        self.ref = "a" * 32
        self.authenticated = authenticated
        self.source_reader = source_reader
        self.source_names = source_names
        self.calls = []
        self.counts = Counter()
        self.answers = ["completed"]
        self.fail_at = {}
        self.expire_at = set()
        self.generation = 0
        self.game_generations = dict.fromkeys(PAGE_GAMES, 0)
        self.login_game = None
        self.uid = UID_A
        self.login_changes_account = False

    def source_error(self, game, source):
        self.counts[game, source] += 1
        key = game, source, self.counts[game, source]
        if key in self.expire_at:
            self.authenticated = False
        return self.fail_at.get(key) if self.authenticated else "AUTHENTICATION_REQUIRED"

    def client(self):
        return ClientSession(self)

    async def exchange(self, message):
        self.calls.append(message)
        method, params = message["method"], message["params"]
        result, error = None, None
        if method == "session.attach":
            result = {"browser": "client-built-in", "source_reader": self.source_reader}
        elif method == "source.check":
            available = (
                params["sources"]
                if self.source_names is None
                else self.source_names.get(params["game"], [])
            )
            result = {"available": [name for name in params["sources"] if name in available]}
        elif method == "login.open":
            self.login_game = params.get("game")
            result = {"page": "synthetic-page"}
        elif method == "login.confirm":
            result = self.answers.pop(0) if self.answers else "completed"
            if result == "completed":
                self.authenticated = True
                self.generation += 1
                for game in [self.login_game] if self.login_game else PAGE_GAMES:
                    self.game_generations[game] += 1
                if self.login_changes_account:
                    self.uid = UID_B
        else:
            raise AssertionError(method)
        return {
            "version": 1,
            "id": message["id"],
            "session": self.ref,
            "result": result,
            "error": error,
        }
