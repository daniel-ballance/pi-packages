import json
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
                "google-ai-ultra/gemini-4-hydrogen:low", "google-ai-ultra/gemini-4-hydrogen:high",
                "google-ai-ultra/gemini-4-neon:high", "google-ai-ultra/gemini-4-neon:xhigh",
                "google-ai-ultra/gemini-4-neon:max",
                "google-ai-ultra/gemini-4-carbon:low", "google-ai-ultra/gemini-4-carbon:medium",
                "google-ai-ultra/gemini-4-carbon:high",
                "google-ai-ultra/gemini-3.5-flash-lite:high",
            ],
        )

    def test_subagent_menu_is_inside_the_realm(self):
        self.assertEqual(outside_realm(model["id"] for model in read("subagents.json")["models"]), [])

    def test_scoped_models_are_realm_families(self):
        self.assertEqual([model for model in read("settings.json")["enabledModels"] if rule_for(model) is None], [])

    def test_parent_only_models_match_family_guards(self):
        unmatched = [
            model
            for model in MODEL_SELECTION["parentOnlyModels"]
            if not any(guard in model for guard in PARENT_ONLY)
        ]
        self.assertEqual(unmatched, [])


if __name__ == "__main__":
    unittest.main()
