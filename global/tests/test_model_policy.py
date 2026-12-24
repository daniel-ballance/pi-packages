import json
import re
import unittest
from pathlib import Path

GLOBAL = Path(__file__).resolve().parents[1]
REPO = GLOBAL.parent
MODEL_SELECTION = json.loads((REPO / ".pi/skills/pareto/model-selection.json").read_text())
# The description contract shared with .pi/skills/pareto/scripts/describe_models.py.
DESCRIPTION = re.compile(
    r"^(?P<role>\S.*\.) \(AA [^()]+\) "
    r"(?:Next: (?P<next>\S+)\.|Highest \S[^;]* entry; if still blocked, return evidence to the parent\.)$"
)
# Groups run from least to most capable; the first entry of each is its main pick.
GROUPS = ["Light", "Everyday", "Strong", "Top"]
GROUP = re.compile(r"^(?P<name>\w+) work, (?P<kind>main|alternate): ")
ROLE_LIMIT = 220
ANALYSIS_WORDS = re.compile(r"dominat|frontier|pareto|realm|ladder|percentile|TODO", re.IGNORECASE)
FORBIDDEN_SETTINGS_KEYS = frozenset({"deviceId", "apiKey", "token", "secret", "password"})
POOL_OF = {
    provider: pool["id"]
    for pool in MODEL_SELECTION["subscriptionPools"]
    for provider in pool["providers"]
}


def read(name):
    return json.loads((GLOBAL / name).read_text())


def grouped_menu():
    """(group, main or alternate, id, next id) for every entry, in menu order."""
    entries = []
    for model in read("subagents.json")["models"]:
        match = DESCRIPTION.match(model["description"])
        group = GROUP.match(match.group("role"))
        entries.append((group.group("name"), group.group("kind"), model["id"], match.group("next")))
    return entries


class ModelPolicyTest(unittest.TestCase):
    def test_menu_models_belong_to_a_subscription_pool(self):
        outside = [model["id"] for model in read("subagents.json")["models"] if model["id"].split("/", 1)[0] not in POOL_OF]
        self.assertEqual(outside, [])

    def test_menu_leaves_out_parent_only_models(self):
        reserved = {model.split("/", 1)[1] for model in MODEL_SELECTION["parentOnlyModels"]}
        menu = [model["id"] for model in read("subagents.json")["models"]]
        self.assertEqual([id for id in menu if id.split("/", 1)[1].rsplit(":", 1)[0] in reserved], [])

    def test_subagent_descriptions_follow_the_contract(self):
        problems = []
        for model in read("subagents.json")["models"]:
            match = DESCRIPTION.match(model.get("description", ""))
            if not match:
                problems.append(f"{model['id']}: not '<role> (AA ...) Next: <id>.' or 'Highest ... entry; ...'")
                continue
            role = match.group("role")
            if not GROUP.match(role):
                problems.append(f"{model['id']}: role must start with '<group> work, main:' or '<group> work, alternate:'")
            if len(role) > ROLE_LIMIT:
                problems.append(f"{model['id']}: role is {len(role)} characters (limit {ROLE_LIMIT})")
            if ANALYSIS_WORDS.search(role) or "/" in role or re.search(r"\d", role):
                problems.append(f"{model['id']}: role uses analysis words, digits, or a model id")
        self.assertEqual(problems, [])

    def test_groups_run_in_order_with_one_main_first(self):
        entries = grouped_menu()
        names = [name for name, _, _, _ in entries]
        self.assertEqual(list(dict.fromkeys(names)), GROUPS)
        self.assertEqual(names, sorted(names, key=GROUPS.index))
        for group in GROUPS:
            kinds = [kind for name, kind, _, _ in entries if name == group]
            self.assertEqual(kinds, ["main"] + ["alternate"] * (len(kinds) - 1), group)

    def test_every_entry_steps_up_to_the_next_groups_main(self):
        entries = grouped_menu()
        mains = {name: model for name, kind, model, _ in entries if kind == "main"}
        for name, _, model, step in entries:
            following = GROUPS[GROUPS.index(name) + 1 :][:1]
            self.assertEqual(step, mains[following[0]] if following else None, model)

    def test_builtin_menu_keeps_the_same_models_groups_and_roles(self):
        readme = (REPO / "packages/subagents/README.md").read_text()
        default_policy = json.loads(re.search(r"```json\n([\s\S]*?)\n```", readme).group(1))
        builtin = [(model["id"].split("/", 1)[1], model["description"]) for model in default_policy["models"]]
        menu = [
            (model["id"].split("/", 1)[1], DESCRIPTION.match(model["description"]).group("role"))
            for model in read("subagents.json")["models"]
        ]
        self.assertEqual(list(dict.fromkeys(builtin)), menu)

    def test_scoped_models_have_no_effort_suffix(self):
        self.assertEqual([model for model in read("settings.json")["enabledModels"] if ":" in model], [])

    def test_session_models_have_a_thinking_level_and_include_the_default(self):
        settings = read("settings.json")
        scoped = settings["enabledModels"]
        self.assertEqual([model for model in scoped if model not in settings["modelThinkingLevels"]], [])
        self.assertIn(f"{settings['defaultProvider']}/{settings['defaultModel']}", scoped)

    def test_global_settings_has_no_machine_secrets(self):
        settings = read("settings.json")
        leaked = sorted(FORBIDDEN_SETTINGS_KEYS.intersection(settings))
        self.assertEqual(leaked, [], f"global/settings.json must not commit machine/credential keys: {leaked}")


if __name__ == "__main__":
    unittest.main()
