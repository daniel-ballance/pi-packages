import json
import re
import unittest
from pathlib import Path

GLOBAL = Path(__file__).resolve().parents[1]
REPO = GLOBAL.parent
MODEL_SELECTION = json.loads((REPO / ".pi/skills/pareto/model-selection.json").read_text())
EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
# The owner's realm, loaded directly from .pi/skills/pareto/model-selection.json.
# The first matching rule decides; a model no rule matches is outside the realm.
REALM_EXCLUDE = tuple(MODEL_SELECTION["realm"]["exclude"])
REALM_EFFORTS = tuple(
    (rule["match"], rule["min"], rule["max"]) for rule in MODEL_SELECTION["realm"]["efforts"]
)
PARENT_ONLY = ("gpt-6-astra", "-carbon")
# The description contract shared with .pi/skills/pareto/scripts/describe_models.py.
DESCRIPTION = re.compile(
    r"^(?P<role>\S.*\.) \(AA [^()]+\) "
    r"(?:Next: (?P<next>\S+)\.|Highest \S[^;]* entry; if still blocked, return evidence to the parent\.)$"
)
ROLE_LIMIT = 220
ANALYSIS_WORDS = re.compile(r"dominat|frontier|pareto|realm|ladder|percentile|TODO", re.IGNORECASE)
FORBIDDEN_SETTINGS_KEYS = frozenset({"deviceId", "apiKey", "token", "secret", "password"})
POOL_OF = {
    provider: pool["id"]
    for pool in MODEL_SELECTION["subscriptionPools"]
    for provider in pool["providers"]
}


def rule_for(model):
    if model.startswith(REALM_EXCLUDE):
        return None
    return next((rule for rule in REALM_EFFORTS if model.startswith(rule[0])), None)


def outside_realm(ids):
    outside = []
    for configuration in ids:
        model, effort = configuration.rsplit(":", 1)
        rule = rule_for(model)
        inside = rule is not None and EFFORTS.index(rule[1]) <= EFFORTS.index(effort) <= EFFORTS.index(rule[2])
        if not inside or any(name in model for name in PARENT_ONLY):
            outside.append(configuration)
    return outside


def invalid_scoped_models(ids):
    return [model for model in ids if ":" in model or rule_for(model) is None]


def read(name):
    return json.loads((GLOBAL / name).read_text())


class ModelPolicyTest(unittest.TestCase):
    def test_rules_cap_floor_exclude_and_reserve(self):
        self.assertEqual(
            outside_realm([
                "openai/gpt-6-luna:high", "openai/gpt-6-luna:max", "openai/gpt-6.2-sol:max",
                "openai-codex/gpt-6-luna:high", "openai-codex/gpt-6.2-sol:max",
                "openai/gpt-6-luna:low", "openai/gpt-6-luna:medium", "openai-codex/gpt-6-luna:medium",
                "openai/gpt-6.2-astra:high", "openai/gpt-6.2-astra:xhigh",
                "openai/gpt-6.2-astra:max", "openai-codex/gpt-6.2-astra:max",
                "openai/gpt-6-astra:high",
                "claude/claude-fable-5-2:low", "claude/claude-fable-5-2:medium",
                "claude/claude-fable-5-2:high", "anthropic/claude-fable-5-2:high",
                "claude/claude-opus-5-5:xhigh", "anthropic/claude-opus-5-5:max",
                "xai/grok-4.7:low", "xai/grok-4.7:xhigh", "claude/claude-haiku-5-5:high",
                "google/gemini-3.1-pro:high",
                "google-ai-ultra/gemini-4-neon:low", "google-ai-ultra/gemini-4-neon:medium",
                "google-ai-ultra/gemini-4-hydrogen:low", "google-ai-ultra/gemini-4-hydrogen:high",
                "google-ai-ultra/gemini-4-hydrogen:max",
                "google-ai-ultra/gemini-4-neon:high", "google-ai-ultra/gemini-4-neon:xhigh",
                "google-ai-ultra/gemini-4-neon:max",
                "google-ai-ultra/gemini-4-carbon:low", "google-ai-ultra/gemini-4-carbon:medium",
                "google-ai-ultra/gemini-4-carbon:high",
                "google-ai-ultra/gemini-3.5-flash-lite:high",
            ]),
            [
                "openai/gpt-6-luna:low", "openai/gpt-6-luna:medium", "openai-codex/gpt-6-luna:medium",
                "openai/gpt-6.2-astra:max", "openai-codex/gpt-6.2-astra:max",
                "openai/gpt-6-astra:high",
                "claude/claude-fable-5-2:high", "anthropic/claude-fable-5-2:high",
                "claude/claude-opus-5-5:xhigh", "anthropic/claude-opus-5-5:max",
                "xai/grok-4.7:xhigh", "claude/claude-haiku-5-5:high",
                "google/gemini-3.1-pro:high",
                "google-ai-ultra/gemini-4-hydrogen:max",
                "google-ai-ultra/gemini-4-neon:high", "google-ai-ultra/gemini-4-neon:xhigh",
                "google-ai-ultra/gemini-4-neon:max",
                "google-ai-ultra/gemini-4-carbon:low", "google-ai-ultra/gemini-4-carbon:medium",
                "google-ai-ultra/gemini-4-carbon:high",
                "google-ai-ultra/gemini-3.5-flash-lite:high",
            ],
        )

    def test_subagent_menu_is_inside_the_realm(self):
        self.assertEqual(outside_realm(model["id"] for model in read("subagents.json")["models"]), [])

    def test_subagent_descriptions_follow_the_contract(self):
        models = read("subagents.json")["models"]
        pools = [POOL_OF[model["id"].split("/", 1)[0]] for model in models]
        problems = []
        for index, model in enumerate(models):
            match = DESCRIPTION.match(model.get("description", ""))
            if not match:
                problems.append(f"{model['id']}: not '<role> (AA ...) Next: <id>.' or 'Highest ... entry; ...'")
                continue
            role = match.group("role")
            if len(role) > ROLE_LIMIT:
                problems.append(f"{model['id']}: role is {len(role)} characters (limit {ROLE_LIMIT})")
            if ANALYSIS_WORDS.search(role) or "/" in role or re.search(r"\d", role):
                problems.append(f"{model['id']}: role uses analysis words, digits, or a model id")
            same_pool_next = index + 1 < len(models) and pools[index + 1] == pools[index]
            expected = models[index + 1]["id"] if same_pool_next else None
            if match.group("next") != expected:
                problems.append(f"{model['id']}: next step should be {expected or 'Highest ... entry'}")
        if len(set(pools)) != len([pool for index, pool in enumerate(pools) if index == 0 or pools[index - 1] != pool]):
            problems.append("each pool's entries must be contiguous")
        self.assertEqual(problems, [])

    def test_scoped_models_are_realm_families(self):
        self.assertEqual(invalid_scoped_models(read("settings.json")["enabledModels"]), [])
        self.assertEqual(
            invalid_scoped_models([
                "google-ai-ultra/gemini-4-carbon",
                "google-ai-ultra/gemini-4-carbon:medium",
                "claude/claude-haiku-5-5",
            ]),
            [
                "google-ai-ultra/gemini-4-carbon:medium",
                "claude/claude-haiku-5-5",
            ],
        )

    def test_parent_only_models_match_family_guards(self):
        unmatched = [
            model
            for model in MODEL_SELECTION["parentOnlyModels"]
            if not any(guard in model for guard in PARENT_ONLY)
        ]
        self.assertEqual(unmatched, [])

    def test_global_settings_has_no_machine_secrets(self):
        settings = read("settings.json")
        leaked = sorted(FORBIDDEN_SETTINGS_KEYS.intersection(settings))
        self.assertEqual(leaked, [], f"global/settings.json must not commit machine/credential keys: {leaked}")

    def test_builtin_subagent_policy_is_inside_the_realm(self):
        readme = (REPO / "packages/subagents/README.md").read_text()
        match = re.search(r"```json\n([\s\S]*?)\n```", readme)
        self.assertIsNotNone(match, "packages/subagents/README.md must document DEFAULT_POLICY")
        default_policy = json.loads(match.group(1))
        self.assertEqual(outside_realm(model["id"] for model in default_policy["models"]), [])


if __name__ == "__main__":
    unittest.main()
