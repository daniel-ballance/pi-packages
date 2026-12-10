"""Exact-executable launcher and runtime-loaded adapter tests; no real accounts."""

import json
import shutil
import sys
from pathlib import Path

import pytest
from pydantic import JsonValue

from pareto.cli import main
from pareto.inventory import ADAPTERS, MAX_INVENTORY_BYTES, Inventory, capture_inventory
from pareto.process import ChildFailure, run_child


def fake_pi(tmp_path: Path, code: str) -> str:
    path = tmp_path / "fake-pi"
    path.write_text(
        f"#!{sys.executable}\nimport json, os, sys\nfrom pathlib import Path\nif sys.argv[1:] == ['--version']:\n print('pi 0.87.1'); sys.exit(0)\n{code}\n"
    )
    path.chmod(0o700)
    return str(path)


def fake_output() -> str:
    return """
path = Path(os.environ['PI_MODEL_INVENTORY_OUTPUT'])
version = os.environ['PI_MODEL_INVENTORY_TARGET_VERSION']
row = {'id':'test/model','provider':'test','model':'model','api':'safe-api','input':['text'], 'contextWindow':100,'maxOutputTokens':50,'thinkingLevels':['medium'], 'thinkingLevelMap':None,'pricing':{'unit':'safe','rates':{'input':1}}, 'billing':{'oauth':True,'subscription':True}}
inventory = {'checkedAt':'2026-09-27T00:00:00Z','piVersion':version,'targetPiVersion':version,'runtimeVerified':True,'schemaVersion':1,'complete':True,'excluded':json.loads(os.environ['PI_MODEL_INVENTORY_EXCLUDE']),'models':[row]}
path.write_text(json.dumps(inventory))
"""


def test_launcher_exact_offline_flags_extensions_exclusions_private_output_cleanup(
    tmp_path: Path,
) -> None:
    args_file, temp_file = tmp_path / "args.json", tmp_path / "temp.txt"
    code = (
        fake_output()
        + f"\nPath({str(args_file)!r}).write_text(json.dumps(sys.argv[1:]))\nPath({str(temp_file)!r}).write_text(str(path))"
    )
    pi = fake_pi(tmp_path, code)
    out = tmp_path / "inventory.json"
    assert (
        main(
            [
                "inventory",
                "--pi",
                pi,
                "--extension",
                "/reviewed/provider.ts",
                "--extension",
                "/reviewed/second.ts",
                "--exclude",
                "test/ignored",
                "--out",
                str(out),
            ]
        )
        == 0
    )
    args = json.loads(args_file.read_bytes())
    assert args[:12] == [
        "--offline",
        "--mode",
        "rpc",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-approve",
        "--extension",
        "/reviewed/provider.ts",
    ]
    assert args.count("--extension") == 3
    assert "--print" not in args and "--model" not in args
    assert Path(args[-1]) == ADAPTERS / "inventory.ts"
    assert Path(args[-1]).is_file()
    result = Inventory.model_validate_json(out.read_bytes())
    assert result.runtimeVerified and result.complete
    assert result.piVersion == result.targetPiVersion == "0.87.1"
    assert result.excluded == ["test/ignored"]
    assert not Path(temp_file.read_text()).parent.exists()
    assert out.stat().st_mode & 0o777 == 0o600
    before = out.read_bytes()
    assert main(["inventory", "--pi", pi, "--out", str(out)]) == 1
    assert out.read_bytes() == before
    assert main(["inventory", "--pi", pi]) == 0


@pytest.mark.parametrize(
    "code",
    [
        "inventory['piVersion']='0.1.0'",
        "inventory['runtimeVerified']=False",
        "inventory['complete']=False",
        "inventory['schemaVersion']=True",
        "inventory['excluded']=['different']",
        "inventory['models'][0]['apiKey']='SECRET'",
        "inventory['models'][0]['id']='other/model'",
        "inventory['checkedAt']='invalid'",
    ],
)
def test_runtime_validation_failures_clean_directory(tmp_path: Path, code: str) -> None:
    marker = tmp_path / "temp"
    pi = fake_pi(
        tmp_path,
        fake_output()
        + f"\nPath({str(marker)!r}).write_text(str(path))\n{code}\npath.write_text(json.dumps(inventory))",
    )
    with pytest.raises(ValueError) as error:
        capture_inventory(pi=pi)
    assert "SECRET" not in str(error.value)
    assert not Path(marker.read_text()).parent.exists()


@pytest.mark.parametrize(
    "behavior", ["failure", "sleep", "flood", "missing", "symlink", "huge"]
)
def test_runtime_failure_bounds_reap_cleanup_no_leak(
    tmp_path: Path, behavior: str
) -> None:
    marker = tmp_path / "temp"
    code = (
        f"Path({str(marker)!r}).write_text(os.environ['PI_MODEL_INVENTORY_OUTPUT'])\n"
    )
    actions = {
        "failure": "print('SECRET_DIAGNOSTIC',file=sys.stderr); sys.exit(7)",
        "sleep": "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(20)",
        "flood": "sys.stdout.write('x'*300000)",
        "missing": "pass",
        "symlink": f"Path(os.environ['PI_MODEL_INVENTORY_OUTPUT']).symlink_to({str(marker)!r})",
        "huge": f"Path(os.environ['PI_MODEL_INVENTORY_OUTPUT']).write_bytes(b'x'*{MAX_INVENTORY_BYTES + 1})",
    }
    pi = fake_pi(tmp_path, code + actions[behavior])
    with pytest.raises(
        OSError if behavior in ("failure", "sleep", "flood") else ValueError
    ) as error:
        capture_inventory(pi=pi, timeout=0.4)
    assert "SECRET" not in str(error.value)
    assert not Path(marker.read_text()).parent.exists()


def test_invalid_version_arguments_and_help_do_not_load_sdk(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    executable = tmp_path / "bad-version"
    executable.write_text(f"#!{sys.executable}\nprint('SECRET_VERSION_OUTPUT')\n")
    executable.chmod(0o700)
    with pytest.raises(ValueError) as error:
        capture_inventory(pi=str(executable))
    assert "SECRET" not in str(error.value)
    with pytest.raises(ValueError):
        capture_inventory(extensions=("reviewed.ts",))
    with pytest.raises(ValueError):
        capture_inventory(pi="pi", sdk_root=tmp_path)
    with pytest.raises(ValueError):
        capture_inventory(pi="pi", excluded=("",))
    with pytest.raises(SystemExit) as help_result:
        main(["inventory", "--help"])
    assert help_result.value.code == 0
    assert "--exclude" in capsys.readouterr().out
    assert main(["inventory", "--sdk-root", str(tmp_path)]) == 1


def mock_sdk(tmp_path: Path, *, error: str = "undefined") -> Path:
    root = tmp_path / "sdk"
    for package, source in {
        "pi-ai": "export const getSupportedThinkingLevels = model => model.reasoning ? ['high'] : ['off'];",
        "pi-coding-agent": f"""
export const VERSION='0.87.1';
let checks=0;
const model={{provider:'test',id:'model',api:'safe',input:['text'],contextWindow:100,maxTokens:50,reasoning:false,headers:{{Authorization:'SECRET'}},baseUrl:'PRIVATE',apiKey:'SECRET',cost:{{input:1,output:2,apiKey:'SECRET',tiers:[{{inputTokensAbove:100,input:2,headers:'SECRET'}}]}}}};
export const ModelRuntime={{create:async options=>{{if(options.allowModelNetwork!==false)throw new Error('network allowed'); return {{ getError:()=>{error},getAvailable:()=>[model],isUsingOAuth:()=>true,isUsingSubscription:()=>true }};}}}};
""",
    }.items():
        directory = root / "node_modules" / "@earendil-works" / package
        directory.mkdir(parents=True)
        (directory / "package.json").write_text(
            json.dumps({"type": "module", "exports": "./index.mjs"})
        )
        (directory / "index.mjs").write_text(source)
    return root


def test_sdk_mode_explicit_root_no_extensions_not_runtime_verified(
    tmp_path: Path,
) -> None:
    root = mock_sdk(tmp_path)
    inventory = capture_inventory(sdk_root=root, excluded=("ignored",))
    assert not inventory.runtimeVerified
    assert inventory.targetPiVersion is None
    assert inventory.models[0].thinkingLevels == ["off"]
    assert inventory.models[0].billing.subscription
    raw = inventory.model_dump_json()
    assert not any(
        value in raw
        for value in ("SECRET", "PRIVATE", "apiKey", "Authorization", "baseUrl")
    )
    assert capture_inventory(sdk_root=root, excluded=("test/model",)).models == []
    assert capture_inventory(sdk_root=root, excluded=("model",)).models == []
    with pytest.raises(ValueError):
        inventory.require_runtime()


@pytest.mark.parametrize(
    "expression", ["'SECRET_ERROR'", "(++checks>1 ? 'SECRET_ERROR' : undefined)"]
)
def test_sdk_errors_generic(tmp_path: Path, expression: str) -> None:
    with pytest.raises(ChildFailure) as error:
        capture_inventory(sdk_root=mock_sdk(tmp_path, error=expression))
    assert "SECRET" not in str(error.value)


def exporter_run(root: Path, code: str) -> bytes:
    adapters = root / "adapters"
    adapters.mkdir(exist_ok=True)
    for name in ("inventory.ts", "public.mjs"):
        shutil.copyfile(ADAPTERS / name, adapters / name)
    script = f"import exporter from {json.dumps((adapters / 'inventory.ts').as_uri())};\n{code}"
    return run_child(
        ["node", "--input-type=module", "-e", script], max_bytes=1024 * 1024
    ).stdout


def test_actual_exporter_registry_oauth_projection_errors_and_shutdown(
    tmp_path: Path,
) -> None:
    root = mock_sdk(tmp_path)
    output = tmp_path / "export.json"
    code = f"""
import fs from 'node:fs';
process.env.PI_MODEL_INVENTORY_OUTPUT={json.dumps(str(output))};
process.env.PI_MODEL_INVENTORY_TARGET_VERSION='0.87.1';
process.env.PI_MODEL_INVENTORY_EXCLUDE='[]';
let handler, stopped=0;
exporter({{on(event, callback){{if(event==='session_start')handler=callback; else if(event==='cache_warming_decision' && callback().action!=='stop')throw new Error('cache warming');}}}});
const model={{provider:'test',id:'model',api:'safe-api',input:['text'],contextWindow:100,maxTokens:50,reasoning:false,cost:{{input:1,output:2,apiKey:'SECRET'}},thinkingLevelMap:{{high:'high',headers:'SECRET'}},headers:{{Authorization:'SECRET'}},baseUrl:'PRIVATE',apiKey:'SECRET'}};
let error, oauth=true, subscription=true, afterError=false;
const ctx={{shutdown(){{stopped++;}},modelRegistry:{{getError:()=>error,getAvailable:()=>{{if(afterError)error='SECRET'; return [model];}},isUsingOAuth:()=>oauth,getProvider:()=>({{auth:{{oauth:{{isSubscription:subscription}}}}}})}}}};
await handler({{}},ctx);
const inventory=JSON.parse(fs.readFileSync(process.env.PI_MODEL_INVENTORY_OUTPUT));
console.log(JSON.stringify(inventory));
fs.unlinkSync(process.env.PI_MODEL_INVENTORY_OUTPUT);
for(const value of ['model','test/model']){{process.env.PI_MODEL_INVENTORY_EXCLUDE=JSON.stringify([value]); await handler({{}},ctx); if(JSON.parse(fs.readFileSync(process.env.PI_MODEL_INVENTORY_OUTPUT)).models.length)throw new Error('exclusion'); fs.unlinkSync(process.env.PI_MODEL_INVENTORY_OUTPUT);}}
process.env.PI_MODEL_INVENTORY_EXCLUDE='[]';
for(const kind of ['no-subscription','no-oauth']){{subscription=kind!=='no-subscription';oauth=kind!=='no-oauth';await handler({{}},ctx);if(JSON.parse(fs.readFileSync(process.env.PI_MODEL_INVENTORY_OUTPUT)).models[0].billing.subscription)throw new Error('classification');fs.unlinkSync(process.env.PI_MODEL_INVENTORY_OUTPUT);}}
const apiKeyCtx={{shutdown(){{stopped++;}},modelRegistry:{{getError:()=>undefined,getAvailable:()=>[model],isUsingOAuth:()=>false,getProvider:()=>({{auth:{{apiKey:{{isSubscription:true}}}}}})}}}};
await handler({{}},apiKeyCtx);
const apiKeyInventory=JSON.parse(fs.readFileSync(process.env.PI_MODEL_INVENTORY_OUTPUT));
if(!apiKeyInventory.models[0].billing.subscription || apiKeyInventory.models[0].billing.oauth)throw new Error('api-key subscription');
fs.unlinkSync(process.env.PI_MODEL_INVENTORY_OUTPUT);
const oauthOverKey={{shutdown(){{stopped++;}},modelRegistry:{{getError:()=>undefined,getAvailable:()=>[model],isUsingOAuth:()=>true,getProvider:()=>({{auth:{{oauth:{{isSubscription:false}},apiKey:{{isSubscription:true}}}}}})}}}};
await handler({{}},oauthOverKey);
if(JSON.parse(fs.readFileSync(process.env.PI_MODEL_INVENTORY_OUTPUT)).models[0].billing.subscription)throw new Error('oauth wins');
fs.unlinkSync(process.env.PI_MODEL_INVENTORY_OUTPUT);
for(const kind of ['version','missing-output','invalid-exclusion','pre-error','post-error']){{error=undefined;afterError=false;process.env.PI_MODEL_INVENTORY_TARGET_VERSION='0.87.1';process.env.PI_MODEL_INVENTORY_OUTPUT={json.dumps(str(output))};process.env.PI_MODEL_INVENTORY_EXCLUDE='[]';if(kind==='version')process.env.PI_MODEL_INVENTORY_TARGET_VERSION='mismatch';if(kind==='missing-output')delete process.env.PI_MODEL_INVENTORY_OUTPUT;if(kind==='invalid-exclusion')process.env.PI_MODEL_INVENTORY_EXCLUDE='[42]';if(kind==='pre-error')error='SECRET';if(kind==='post-error')afterError=true;await handler({{}},ctx);if(fs.existsSync({json.dumps(str(output))}))throw new Error('failed open');}}
if(stopped!==12)throw new Error('shutdown not always called:'+stopped);
"""
    raw = exporter_run(root, code)
    inventory = Inventory.model_validate_json(raw)
    assert inventory.runtimeVerified
    assert inventory.models[0].thinkingLevels == ["off"]
    assert inventory.models[0].billing.subscription
    assert not any(
        value.encode() in raw
        for value in (
            "SECRET",
            "PRIVATE",
            "Authorization",
            "baseUrl",
            "apiKey",
            "headers",
        )
    )


def test_public_projection_standalone_and_invalid_exclusions(tmp_path: Path) -> None:
    script = f"""
import {{publicModel,exclusions}} from {json.dumps((ADAPTERS / "public.mjs").as_uri())};
const value=publicModel({{provider:'test',id:'stub',api:'test',input:['text'],contextWindow:100,maxTokens:50,cost:{{input:1,output:2}},headers:{{Authorization:'SECRET'}},apiKey:'SECRET',baseUrl:'PRIVATE'}},['medium'],{{oauth:true,subscription:true,apiKey:'SECRET'}});
console.log(JSON.stringify(value));
for(const raw of ['null','{{}}','[42]','["","a"]','["a","a"]','malformed']){{let failed=false;try{{exclusions(raw)}}catch{{failed=true}}if(!failed)throw new Error('invalid accepted')}}
"""
    raw = run_child(["node", "--input-type=module", "-e", script]).stdout
    assert b"SECRET" not in raw and b"PRIVATE" not in raw
    assert json.loads(raw)["id"] == "test/stub"


def test_inventory_growing_after_stat_is_bounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    pi = fake_pi(
        tmp_path, fake_output() + f"\npath.write_bytes(b'x'*{MAX_INVENTORY_BYTES + 1})"
    )
    original = Path.stat

    def understated(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        info = original(path, follow_symlinks=follow_symlinks)
        if path.name == "inventory.json":
            fields = list(info)
            fields[6] = 1
            return os.stat_result(fields)
        return info

    monkeypatch.setattr(Path, "stat", understated)
    with pytest.raises(ValueError, match="details withheld"):
        capture_inventory(pi=pi)


def test_sdk_cannot_claim_runtime_verification(tmp_path: Path) -> None:
    executable = tmp_path / "lying-sdk"
    executable.write_text(
        f"#!{sys.executable}\nimport json\nprint(json.dumps({{'schemaVersion':1,'complete':True,'runtimeVerified':True,'piVersion':'1.0.0','targetPiVersion':'1.0.0','checkedAt':'2026-01-01','models':[]}}))\n"
    )
    executable.chmod(0o700)
    with pytest.raises(ValueError, match="details withheld"):
        capture_inventory(sdk_root=tmp_path, node=str(executable))


def test_invalid_thinking_map_keys() -> None:
    with pytest.raises(ValueError):
        Inventory.model_validate(
            {
                "schemaVersion": 1,
                "complete": True,
                "runtimeVerified": True,
                "piVersion": "1.0.0",
                "targetPiVersion": "1.0.0",
                "checkedAt": "2026-01-01",
                "models": [
                    {
                        "id": "test/model",
                        "provider": "test",
                        "model": "model",
                        "thinkingLevels": ["high"],
                        "thinkingLevelMap": {"guess": "high"},
                        "billing": {"subscription": True},
                    }
                ],
            }
        )


@pytest.mark.parametrize("value", [True, "high", ["unknown"], ["high", "high"]])
def test_inventory_thinking_levels_validate(value: JsonValue) -> None:
    with pytest.raises(ValueError):
        Inventory.model_validate(
            {
                "schemaVersion": 1,
                "complete": True,
                "runtimeVerified": True,
                "piVersion": "1.0.0",
                "targetPiVersion": "1.0.0",
                "checkedAt": "2026-01-01",
                "models": [
                    {
                        "id": "test/model",
                        "provider": "test",
                        "model": "model",
                        "thinkingLevels": value,
                        "billing": {"subscription": True},
                    }
                ],
            }
        )
