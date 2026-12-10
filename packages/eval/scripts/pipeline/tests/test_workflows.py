# SPDX-License-Identifier: Apache-2.0
"""The numbers PR and the workflows that make and gate it: a numbers PR
changes only what `render` writes, none of which re-runs the benchmark,
and the docs among them redeploy the site; the workflows agree with the
pipeline on the names the gate reads; every action is pinned."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from pipeline import approval, compare, docs, models, parity, plan, proposal, settings, views
from pipeline.plan import push_paths, triggers

WORKFLOWS = views.ROOT / ".github" / "workflows"
BENCH, DOCS, APPROVAL = WORKFLOWS / "bench.yml", WORKFLOWS / "docs.yml", WORKFLOWS / "bench-approval.yml"


def rendered_paths() -> list[str]:
    """Every file `render` writes now, and every file of published-bench."""
    published = [p.relative_to(views.ROOT).as_posix() for p in settings.PUBLISHED.rglob("*") if p.is_file()]
    figures = [p.relative_to(views.ROOT).as_posix() for p in (views.ROOT / docs.FIGURES).glob("*.svg")]
    return [*docs.BLOCKS, *figures, *published]


def test_the_glob_reads_as_github_does():
    assert triggers(["src/**"], "src/a/b.ts") and not triggers(["src/*"], "src/a/b.ts")
    assert not triggers(["packages/eval/scripts/**", "!packages/eval/scripts/**/tests/**"],
                        "packages/eval/scripts/pipeline/tests/test_cli.py")
    assert triggers(["!a/**", "a/**"], "a/b")


def test_a_numbers_pr_never_starts_a_benchmark_run():
    paths = push_paths(BENCH)
    rendered = rendered_paths()
    assert len(rendered) > 20
    assert [p for p in rendered if not proposal.allowed(p)] == []
    assert [p for p in rendered if triggers(paths, p)] == []
    # Nor would any other file a numbers PR may change.
    for p in ("packages/eval/published-bench/r3/new-report.json", "assets/readme/new-figure.svg"):
        assert proposal.allowed(p) and not triggers(paths, p)


@pytest.mark.parametrize("path", [
    "src/defaults.ts", "package-lock.json", "tsconfig.build.json", "packages/eval/scripts/ab/char_metrics.py",
    "packages/eval/scripts/pipeline/capture.py", "packages/eval/scripts/pipeline/compare.py",
    "packages/eval/src/nullpii_eval/public_datasets.py", "packages/eval/requirements-pipeline.txt",
    ".github/workflows/bench.yml",
])
def test_a_change_the_numbers_depend_on_starts_a_run(path):
    assert triggers(push_paths(BENCH), path)


@pytest.mark.parametrize("path", [
    "packages/eval/scripts/pipeline/tests/test_cli.py", "packages/eval/scripts/pipeline/approval.py",
    "packages/eval/scripts/pipeline/card.py", "docs/index.md", ".github/workflows/bench-approval.yml",
    "MODEL_CARD.md",
])
def test_a_change_no_number_depends_on_starts_none(path):
    assert not triggers(push_paths(BENCH), path)


@pytest.mark.parametrize("path", [
    "packages/eval/scripts/pipeline/compare.py", "packages/eval/scripts/bench_pipeline.py", "src/index.ts",
    ".github/workflows/ci.yml",
])
def test_nothing_a_numbers_pr_may_change_is_code(path):
    assert not proposal.allowed(path)


def test_the_site_redeploys_when_a_numbers_pr_changes_what_it_shows():
    paths = push_paths(DOCS)
    for p in rendered_paths():
        on_site = p in (docs.README, docs.METHOD) or p.startswith(f"{docs.FIGURES}/")
        assert triggers(paths, p) == on_site, p


def test_the_numbers_pr_commits_every_file_it_may_change():
    added = re.search(r"git add -- (.+)", BENCH.read_text(encoding="utf-8")).group(1).split()
    assert sorted(added) == sorted([proposal.PUBLISHED_PREFIX.rstrip("/"), *docs.BLOCKS, docs.FIGURES])


def test_the_workflows_use_the_names_the_gate_reads():
    bench = BENCH.read_text(encoding="utf-8")
    branch = re.search(r"NUMBERS_BRANCH: (.+)", bench).group(1).strip()
    m = re.fullmatch(r"\$\{\{ needs\.plan\.outputs\.model == 'nano' && '(\S+)' \|\| '(\S+)' \}\}"
                     r"\$\{\{ github\.run_id \}\}", branch)
    assert m is not None
    assert all(approval.BRANCH.fullmatch(f"{prefix}18947312345") for prefix in m.groups())
    assert f"-f context={approval.COMPARE_CONTEXT}" in bench
    assert "bench-accept-worse" == approval.ACCEPT_LABEL == proposal.ACCEPT_LABEL
    assert f"create {approval.ACCEPT_LABEL} " in bench and f"create {approval.MANUAL_LABEL} " in bench
    assert approval.PUBLISHED_PREFIX == proposal.PUBLISHED_PREFIX
    assert f"actions/runs/${{{{ github.run_id }}}}" in bench and "context=bench/compare" in bench
    assert approval.BENCH_WORKFLOW == ".github/workflows/bench.yml"
    assert proposal.APPROVAL_CONTEXT == approval.APPROVAL_CONTEXT
    assert "pipeline/approval.py" in APPROVAL.read_text(encoding="utf-8")
    # The verdict comes from compare's exit codes.
    assert f'if [ "$CODE" = {compare.EXIT_WORSE} ]' in bench
    assert f"0|{compare.EXIT_CHANGED}|{compare.EXIT_WORSE})" in bench


def test_no_workflow_runs_the_benchmark_on_a_pull_request():
    on = BENCH.read_text(encoding="utf-8").split("\non:\n")[1].split("\npermissions:")[0]
    triggers_ = [line.strip() for line in on.splitlines() if re.match(r"^  [a-z_]+:", line)]
    assert triggers_ == ["push:", "workflow_dispatch:"]


USES = re.compile(r"^\s*(?:-\s+)?uses:\s*(\S+)", re.M)


@pytest.mark.parametrize("workflow", sorted(WORKFLOWS.glob("*.yml")), ids=lambda p: p.name)
def test_every_action_is_pinned_and_every_checkout_keeps_no_credentials(workflow):
    text = workflow.read_text(encoding="utf-8")
    for ref in USES.findall(text):
        if ref.startswith("./"):
            continue
        assert re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", ref), f"{workflow.name}: {ref} is not pinned by SHA"
    checkouts = text.count("uses: actions/checkout@")
    assert text.count("persist-credentials: false") >= checkouts
    assert re.search(r"^permissions:", text, re.M), f"{workflow.name}: no top-level permissions"


# The PR itself ---------------------------------------------------------------------

MEASURED = {"nullpii": "0.5.4", "model": "lBroth/nullpii@5dd3c799", "backend": "cpu",
            "cpus": ["AMD EPYC 7763 64-Core Processor"]}
RUN = proposal.Run(commit="c0ffee" * 6 + "abcd", compare_exit=compare.EXIT_WORSE,
                   run_url="https://github.com/lBroth/nullpii/actions/runs/1",
                   runner="GitHub-hosted ubuntu-24.04 runners", measured=MEASURED)
CHANGED = ["README.md", "packages/eval/published-bench/ab1/scores-ab1-a.json"]


def test_the_body_says_what_was_measured_on_what_and_the_report():
    body = proposal.body(RUN, "**1 worse**\n\n- AB-1 a · keep\n", CHANGED)
    for said in (RUN.commit, settings.FROZEN_REVISION, settings.FROZEN_MANIFEST_SHA256, "CPU re-measurement",
                 RUN.runner, MEASURED["model"], "nullpii 0.5.4", "CPU model: AMD EPYC 7763 64-Core Processor",
                 "**1 worse**", "- AB-1 a · keep", "Something got worse",
                 approval.ACCEPT_LABEL, "gh pr merge <number> --repo lBroth/nullpii --squash", "measured nullpii on CUDA"):
        assert said in body
    assert "auto" not in body.lower().replace("automatically", "")
    assert proposal.title(RUN) == f"chore(bench): CPU re-measurement of {RUN.commit[:12]} (something got worse)"


def test_the_body_of_numbers_that_only_moved_says_so():
    moved = proposal.Run(**{**RUN.__dict__, "compare_exit": compare.EXIT_CHANGED})
    body = proposal.body(moved, "**2 moved**\n", CHANGED)
    assert "none got worse" in body and "Something got worse" not in body
    assert proposal.title(moved).endswith("(numbers moved)")


def test_a_long_report_is_cut_at_a_line_and_points_to_the_whole():
    report = "".join(f"- row {i}: {'x' * 80}\n" for i in range(2000))
    body = proposal.body(RUN, report, CHANGED)
    assert len(body) < 65_536
    assert "all of it is the `bench-report` artifact" in body
    shown = body.split("## compare's report\n\n")[1].split("\n\nThe report is longer")[0]
    assert all(line.startswith("- row ") and line.endswith("x" * 80) for line in shown.splitlines())


def test_render_changing_nothing_or_anything_else_is_refused():
    with pytest.raises(proposal.ProposalError, match="changed no file"):
        proposal.check_changes([])
    with pytest.raises(proposal.ProposalError, match="src/defaults.ts"):
        proposal.check_changes(["README.md", "src/defaults.ts"])
    assert proposal.check_changes(CHANGED) == CHANGED


def test_every_kind_of_change_is_seen(tmp_path):
    def git(*args):
        subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True)
    git("init", "-q")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    for name in ("kept.md", "edited.md", "gone.md", "moved.md"):
        (tmp_path / name).write_text(name * 10)
    git("add", ".")
    git("commit", "-qm", "x")
    (tmp_path / "edited.md").write_text("changed")
    (tmp_path / "gone.md").unlink()
    (tmp_path / "dir with space").mkdir()
    git("mv", "moved.md", "dir with space/moved.md")
    (tmp_path / "new.md").write_text("new")
    assert proposal.changed_paths(tmp_path) == sorted(
        ["edited.md", "gone.md", "moved.md", "dir with space/moved.md", "new.md"])


def _jobs(workflow: Path) -> dict[str, str]:
    """Each job's text, by name."""
    text = workflow.read_text(encoding="utf-8").split("\njobs:\n", 1)[1]
    parts = re.split(r"^  ([a-z][a-z0-9-]*):\n", text, flags=re.MULTILINE)
    return dict(zip(parts[1::2], parts[2::2]))


def test_every_job_that_holds_a_bench_secret_runs_in_the_bench_environment():
    jobs = _jobs(BENCH)
    holders = {n for n, t in jobs.items() if "secrets." in t}
    assert holders == {"reproduce", "capture", "parity", "score", "propose", "supersede"}
    assert all("    environment: bench\n" in jobs[n] for n in holders)
    assert "environment" not in jobs["build"] and "secrets." not in jobs["build"]


def test_the_approval_gate_uses_no_secret_and_no_environment():
    text = APPROVAL.read_text(encoding="utf-8")
    assert "secrets." not in text and "environment" not in text.split("\njobs:")[1]
    assert "pull_request_target" in text and "edited" in text
    assert "if: ${{ failure() }}" in text


def test_the_model_cards_token_is_the_huggingface_environments():
    job = _jobs(WORKFLOWS / "release.yml")["model-card"]
    assert "name: huggingface" in job and "secrets.HF_MODEL_CARD_TOKEN" in job and "timeout-minutes:" in job
    assert all("HF_MODEL_CARD_TOKEN" not in t for n, t in _jobs(WORKFLOWS / "release.yml").items() if n != "model-card")


def test_the_nano_model_is_built_without_a_secret_and_published_with_its_own_token():
    jobs = _jobs(WORKFLOWS / "release.yml")
    build, publish = jobs["nano-build"], jobs["nano-publish"]
    assert "secrets." not in build and "environment" not in build
    assert "uses: ./.github/actions/nano-build\n" in build
    assert "name: huggingface" in publish and "secrets.HF_NANO_TOKEN" in publish and "timeout-minutes:" in publish
    assert "needs: [nano-build, publish, publish-gateway]" in publish and "contains(github.ref_name, '-')" in publish
    assert "model-card --model nano" in publish and "--weights" in publish and "--upload" in publish
    assert all("HF_NANO_TOKEN" not in t for n, t in jobs.items() if n != "nano-publish")


RELEASE = WORKFLOWS / "release.yml"
FORGE_SECRETS = ("FORGE_EMAIL", "FORGE_API_TOKEN")


def _needs(job: str) -> list[str]:
    m = re.search(r"^    needs: (\[[^\]]*\]|\S+)$", job, flags=re.MULTILINE)
    if m is None:
        return []
    return [n.strip() for n in m.group(1).strip("[]").split(",")]


def test_every_release_job_holding_a_secret_runs_in_its_environment():
    jobs = _jobs(RELEASE)
    environments = {n: re.search(r"^      name: (\S+)$", t, flags=re.MULTILINE).group(1)
                    for n, t in jobs.items() if "secrets." in t}
    assert environments == {"model-card": "huggingface", "nano-publish": "huggingface",
                            "forge-deploy": "forge-production"}


def test_the_jira_app_is_deployed_with_the_built_model_after_the_owners_approval():
    jobs = _jobs(RELEASE)
    job = jobs["forge-deploy"]
    assert _needs(job) == ["nano-build", "nano-card"]
    assert "github.event_name == 'push'" in job and "!contains(github.ref_name, '-')" in job
    assert "name: forge-production" in job and "timeout-minutes:" in job
    assert all(f"{name}: ${{{{ secrets.{name} }}}}" in job for name in FORGE_SECRETS)
    assert all(name not in t for n, t in jobs.items() if n != "forge-deploy" for name in FORGE_SECRETS)
    assert "name: nano-model" in job and 'node scripts/package.mjs "$RUNNER_TEMP/nano" out' in job
    assert "working-directory: packages/atlassian-forge/deploy" in job and "npm install" not in job
    assert '"@forge/cli": "16.1.0"' in (views.ROOT / "packages/atlassian-forge/deploy/package.json").read_text()
    assert "npm ci --ignore-scripts" in job and "forge settings set usage-analytics false" in job
    assert "forge deploy --non-interactive --environment production" in job


def test_nothing_is_published_before_the_nano_model_is_built_and_its_card_checked():
    jobs = _jobs(RELEASE)
    assert _needs(jobs["publish"]) == ["verify", "nano-build", "nano-card"]
    card = jobs["nano-card"]
    assert "secrets." not in card and "environment" not in card and "fetch-depth: 0" in card
    assert 'model-card --model nano --tag "$GITHUB_REF_NAME"\n' in card and "--upload" not in card

    def upstream(name: str) -> set[str]:
        return {n for d in _needs(jobs[name]) for n in (d, *upstream(d))}
    publishers = ("publish", "publish-gateway", "model-card", "nano-publish", "github-release", "image", "forge-deploy")
    assert all({"nano-build", "nano-card"} <= upstream(n) for n in publishers)


def test_a_manual_release_run_only_builds_the_nano_model():
    text = RELEASE.read_text(encoding="utf-8")
    assert "\n  workflow_dispatch:\n" in text.split("\njobs:\n")[0]
    jobs = _jobs(RELEASE)
    assert "if: github.event_name == 'push'" in jobs["verify"]
    assert "github.event_name == 'workflow_dispatch' && needs.verify.result == 'skipped'" in jobs["nano-build"]

    def push_only(name: str) -> bool:
        job = jobs[name]
        own = re.search(r"^    if: (.+)$", job, flags=re.MULTILINE)
        if own is not None and "github.event_name == 'push'" in own.group(1) and "||" not in own.group(1):
            return True
        # A job with no `if` of its own is skipped when a job it needs is.
        return own is None and any(push_only(n) for n in _needs(job))
    assert [n for n in jobs if n != "nano-build" and not push_only(n)] == []


def test_two_runs_of_one_ref_never_overlap_and_another_ref_never_evicts_mains():
    text = BENCH.read_text(encoding="utf-8")
    assert "  group: bench-${{ github.ref }}-${{ inputs.model || 'full' }}\n  cancel-in-progress: false" in text


PIP = re.compile(r"pip install [^\n]*")


@pytest.mark.parametrize("workflow", ["bench.yml", "ci.yml", "release.yml"])
def test_every_python_install_is_locked_by_hash(workflow):
    installs = PIP.findall((WORKFLOWS / workflow).read_text(encoding="utf-8"))
    assert installs and all("--require-hashes" in i and " -r " in i for i in installs)


@pytest.mark.parametrize("lock", ["requirements-pipeline.txt", "requirements-pipeline-test.txt"])
def test_every_locked_requirement_has_a_hash(lock):
    text = (settings.EVAL / lock).read_text(encoding="utf-8")
    entries = re.split(r"\n(?=[a-z])", text.split("\n", 2)[2])
    assert entries and all("--hash=sha256:" in e for e in entries if e.strip())
    pins = dict(re.findall(r"^([a-z0-9-]+)==([^ ;\\]+)", text, re.MULTILINE))
    assert pins["numpy"] == "2.4.4" and pins["huggingface-hub"] == "1.14.0"


def test_the_capture_jobs_only_restore_npms_cache():
    jobs = _jobs(BENCH)
    assert "actions/cache/restore@" in jobs["capture"] and "cache: npm" not in jobs["capture"]
    assert "cache: npm" not in BENCH.read_text(encoding="utf-8")


def test_the_apps_token_never_reaches_a_step_that_runs_repository_code():
    job = _jobs(BENCH)["propose"]
    steps = re.split(r"\n      - ", job)
    for step in steps:
        if "steps.app.outputs.token" in step:
            assert "python" not in step and "node " not in step and "npm" not in step, step[:80]


def test_a_rerun_of_propose_reuses_what_it_pushed_and_never_forces():
    job = _jobs(BENCH)["propose"]
    assert "ls-remote --exit-code origin" in job and "--force" not in job and "push -f" not in job
    assert 'gh pr list --head "$NUMBERS_BRANCH"' in job


def test_older_numbers_prs_are_closed_by_a_newer_run():
    job = _jobs(BENCH)["supersede"]
    assert "gh pr close" in job and "--delete-branch" in job and '[[ "$branch" =~ $BRANCHES ]] || continue' in job
    assert "isCrossRepository | not" in job
    # Each model closes only its own older PRs.
    assert "BRANCHES: ${{ needs.plan.outputs.model == 'nano' && '^bench/nano-run-[0-9]+$' || '^bench/run-[0-9]+$' }}" in job
    for pattern, branch, closed in (("^bench/run-[0-9]+$", "bench/run-12", True),
                                    ("^bench/run-[0-9]+$", "bench/nano-run-12", False),
                                    ("^bench/nano-run-[0-9]+$", "bench/nano-run-12", True),
                                    ("^bench/nano-run-[0-9]+$", "bench/run-12", False)):
        assert bool(re.fullmatch(pattern, branch)) == closed


# nullpii-nano's runs -------------------------------------------------------------------

ACTION = views.ROOT / ".github" / "actions" / "nano-build" / "action.yml"


def test_a_dispatch_chooses_the_model_full_by_default():
    on = BENCH.read_text(encoding="utf-8").split("\njobs:\n")[0]
    dispatch = on.split("  workflow_dispatch:\n", 1)[1]
    assert "      model:\n" in dispatch and "type: choice" in dispatch
    assert "options: [full, nano]" in dispatch and "default: full" in dispatch


def test_both_workflows_build_nullpii_nano_with_one_shared_action():
    action = ACTION.read_text(encoding="utf-8")
    assert "using: composite" in action
    assert "fetch_shrink_inputs.py" in action and "shrink_model.py" in action
    assert "--require-hashes" in action and "requirements-shrink.txt" in action
    assert "name: ${{ inputs.artifact }}" in action and "default: nano-model" in action
    for workflow in (BENCH, RELEASE):
        job = _jobs(workflow)["nano-build"]
        assert "uses: ./.github/actions/nano-build\n" in job and "secrets." not in job
        assert "python -I scripts/shrink_model.py" not in workflow.read_text(encoding="utf-8")
    assert "needs.plan.outputs.model == 'nano'" in _jobs(BENCH)["nano-build"]


PINNED = models.NANO.pins(views.ROOT).identity
OLD_BUILD = f"{models.NANO.repo}@sha256:{'0' * 64}"
MEASURED_AT, SKIPPED, CANCELLED = "a" * 40, "b" * 40, "c" * 40


def _tree(tmp_path, version, nano=None, commit=MEASURED_AT):
    """A tree at package.json `version` whose published-bench/ measured
    `commit`, and whose published-bench/nano/ measured `nano` (nullpii
    version, model), or holds no run."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    (tmp_path / "package.json").write_text(json.dumps({"version": version}))
    pins = tmp_path / models.NANO_PINS
    pins.parent.mkdir(parents=True)
    shutil.copy(views.ROOT / models.NANO_PINS, pins)
    runs = [(settings.PUBLISHED, {"nullpii": version, "model": "lBroth/nullpii@" + "5" * 40, "commit": commit})]
    if nano is not None:
        runs.append((models.NANO.published, {"nullpii": nano[0], "model": nano[1], "commit": commit}))
    for published, measured in runs:
        out = tmp_path / published.relative_to(views.ROOT)
        out.mkdir(parents=True, exist_ok=True)
        (out / views.OUTPUTS_MARKER).write_text(json.dumps({views.MEASURED_KEY: {**measured, "backend": "cpu"}}))
    return tmp_path


def _since(changes: dict[str, list[str]]):
    """git, as `plan` asks it: the files changed since a commit, None for
    one it cannot see."""
    return lambda root, commit: changes.get(commit)


@pytest.mark.parametrize("version, nano, due", [
    # A re-pin of nano-model.json measures nullpii-nano.
    ("0.6.0", ("0.6.0", OLD_BUILD), True),
    # A minor or major bump measures it; a patch bump does not.
    ("0.7.0", ("0.6.3", PINNED), True),
    ("1.0.0", ("0.6.3", PINNED), True),
    ("0.6.4", ("0.6.3", PINNED), False),
    # Never measured: due.
    ("0.6.0", None, True),
])
def test_nano_is_due_on_updates_only(tmp_path, version, nano, due):
    assert plan.models_due(_tree(tmp_path, version, nano), _since({MEASURED_AT: []}))["nano"] is due


@pytest.mark.parametrize("changed, due", [
    (["src/engine.ts"], True),
    (["package.json"], True),
    # The full model's filter is as it was: tests, the approval gate, the
    # card and nano-model.json change none of its numbers.
    (["packages/eval/scripts/pipeline/tests/test_cli.py", "packages/eval/scripts/pipeline/card.py"], False),
    ([models.NANO_PINS], False),
    ([], False),
])
def test_the_full_model_is_due_when_its_files_differ_from_the_measured_commit(tmp_path, changed, due):
    root = _tree(tmp_path, "0.6.0", ("0.6.0", PINNED))
    assert plan.models_due(root, _since({MEASURED_AT: changed}))["full"] is due


def test_a_measured_commit_that_is_unknown_or_unseen_measures_the_full_model(tmp_path):
    root = _tree(tmp_path, "0.6.0", ("0.6.0", PINNED))
    assert plan.models_due(root, _since({}))["full"] is True
    root = _tree(tmp_path / "older", "0.6.0", ("0.6.0", PINNED), commit="")
    assert plan.models_due(root, _since({"": []}))["full"] is True


def test_a_cancelled_waiting_run_loses_nothing(tmp_path):
    """Push B (src/) waits behind a running A; push C (nano-model.json
    alone) cancels B's waiting run. C's plan still measures B's change, as
    published-bench/ has not measured it, and the re-pin."""
    root = _tree(tmp_path, "0.6.0", ("0.6.0", OLD_BUILD))
    since = _since({MEASURED_AT: ["src/engine.ts", models.NANO_PINS]})
    assert plan.models_due(root, since) == {"full": True, "nano": True}
    # Once a nano run of the re-pin is published, a later push whose
    # waiting run was cancelled still sees it as measured.
    root = _tree(tmp_path / "after", "0.6.0", ("0.6.0", PINNED))
    assert plan.models_due(root, since) == {"full": True, "nano": False}


def _pins(**files):
    data = json.loads((views.ROOT / models.NANO_PINS).read_text())
    for name, sha in files.items():
        data["files"][name]["sha256"] = sha
    return data


OLDER_PINS = _pins(**{next(iter(_pins()["files"])): "0" * 64})


@pytest.mark.parametrize("prs, runs, dispatched", [
    # Nothing measures it: dispatched.
    ([], [], True),
    # A waiting numbers PR of this build and minor: not dispatched again.
    ([{"number": 7, "branch": "bench/nano-run-1", "measured": {"nullpii": "0.6.2", "model": PINNED}}], [], False),
    # A waiting PR of an older build, or of another minor: dispatched (the
    # newer PR supersedes it).
    ([{"number": 7, "branch": "bench/nano-run-1", "measured": {"nullpii": "0.6.0", "model": OLD_BUILD}}], [], True),
    ([{"number": 7, "branch": "bench/nano-run-1", "measured": {"nullpii": "0.5.9", "model": PINNED}}], [], True),
    ([{"number": 7, "branch": "bench/nano-run-1", "measured": {}}], [], True),
    # A queued or running nano run of a commit that pins this build.
    ([], [{"run": 1, "sha": "d" * 40, "pins": _pins(), "version": "0.6.0"}], False),
    # One of older pins, or of another minor, or unreadable: dispatched.
    ([], [{"run": 1, "sha": "d" * 40, "pins": OLDER_PINS, "version": "0.6.0"}], True),
    ([], [{"run": 1, "sha": "d" * 40, "pins": _pins(), "version": "0.5.0"}], True),
    ([], [{"run": 1, "sha": "d" * 40, "pins": {}, "version": "0.6.0"}], True),
    # Records that are not objects are ignored.
    ([{"number": 7, "measured": "x"}, {"number": 8, "measured": None}, "x"], ["x", None], True),
])
def test_a_due_nano_run_is_not_dispatched_while_one_already_measures_this_build(tmp_path, prs, runs, dispatched):
    root = _tree(tmp_path, "0.6.0", ("0.6.0", OLD_BUILD))
    assert plan.models_due(root, _since({MEASURED_AT: []}))["nano"] is True
    assert (plan.nano_covered(root, prs, runs) is None) is dispatched


def test_the_nano_dispatch_job_feeds_the_open_nano_prs_and_runs_to_the_decision():
    job = _jobs(BENCH)["nano-dispatch"]
    assert "run-name: bench ${{ inputs.model || 'on push' }}" in BENCH.read_text()
    assert 'test("^bench/nano-run-[0-9]+$")' in job and "isCrossRepository | not" in job
    assert '.displayTitle == "bench nano" and .status != "completed"' in job
    assert "packages/eval/published-bench/nano/OUTPUTS.json?ref=$sha" in job
    assert f"contents/{models.NANO_PINS}?ref=$sha" in job and "contents/package.json?ref=$sha" in job
    assert 'nano-covered --prs "$RUNNER_TEMP/covered/prs.json" --runs "$RUNNER_TEMP/covered/runs.json"' in job
    assert "if: ${{ steps.covered.outputs.dispatch == 'true' }}" in job
    assert approval.BRANCH.fullmatch("bench/nano-run-12")
    # Fail open: an empty read is left out, and a failed one dispatches.
    assert "set -o pipefail" in job and '[ -n "$measured" ] || continue' in job
    assert 'if ! gather; then' in job and 'rm -f "$dir/prs.json" "$dir/runs.json"' in job


def test_git_names_the_files_changed_since_a_commit_and_none_for_an_unknown_one():
    head = subprocess.run(["git", "-C", str(views.ROOT), "rev-parse", "HEAD"], capture_output=True, text=True,
                          check=True).stdout.strip()
    assert plan.git_changed(views.ROOT, head) is not None
    assert plan.git_changed(views.ROOT, "f" * 40) is None


def test_the_push_filter_runs_on_the_nano_pins_and_the_full_filter_does_not():
    assert triggers(push_paths(BENCH), models.NANO_PINS)
    assert not triggers(plan.full_paths(), models.NANO_PINS)
    assert plan.full_paths() == [p for p in push_paths(BENCH) if p != models.NANO_PINS]


def test_the_plan_job_reads_no_api_and_hands_the_models_on():
    jobs = _jobs(BENCH)
    job = jobs["plan"]
    assert "secrets." not in job and "environment" not in job and "GH_TOKEN" not in job and "gh " not in job
    assert "permissions:\n      contents: read\n    outputs:" in job
    assert "nano: ${{ steps.plan.outputs.nano }}" in job
    assert 'python -I "$PIPELINE" plan > "$RUNNER_TEMP/plan.txt"' in job
    assert 'echo "model=$INPUT_MODEL" >> "$GITHUB_OUTPUT"' in job
    assert ".measured.commit" in job and "fetch --quiet --no-tags --depth=1 origin \"$measured\"" in job
    assert all("plan" in re.search(r"needs: (.+)", jobs[n]).group(1)
               for n in ("build", "nano-build", "reproduce", "capture", "parity", "score", "propose", "supersede"))
    # Nothing the full model's run does waits for the nano dispatch.
    assert not any("nano-dispatch" in re.search(r"needs: (.+)", body).group(1)
                   for name, body in jobs.items() if name != "nano-dispatch" and "needs:" in body)


def test_the_nano_dispatch_job_alone_may_start_a_run_and_only_when_nano_is_due():
    job = _jobs(BENCH)["nano-dispatch"]
    assert "    needs: plan\n" in job and "if: ${{ needs.plan.outputs.nano == 'true' }}" in job
    assert "actions: write" in job and "pull-requests: read" in job and "secrets." not in job
    assert sum("actions: write" in body for body in _jobs(BENCH).values()) == 1
    # The token is where gh runs, never where pip and the pipeline run.
    steps = job.split("      - ")
    holding = [step for step in steps if "GH_TOKEN" in step]
    assert len(holding) == 2 and not any("python" in step or "pip " in step for step in holding)
    assert "gh workflow run bench.yml --ref main -f model=nano" in holding[1]
    assert "steps.covered.outputs.dispatch == 'true'" in holding[1]


def test_a_nano_run_captures_with_the_built_model_and_writes_published_bench_nano():
    jobs = _jobs(BENCH)
    capture = jobs["capture"]
    assert "name: nano-model" in capture and 'model+=(--model-dir "$RUNNER_TEMP/nano")' in capture
    assert '"${model[@]}"' in capture and "model=(--model \"$MODEL\")" in capture
    score = jobs["score"]
    assert '--model "$MODEL"' in score.split("measured-differs")[0] and 'measured-differs --run "$RUNNER_TEMP/work/out" --model "$MODEL"' in score
    propose = jobs["propose"]
    out = parity.PARITY.relative_to(views.ROOT).as_posix()
    assert f'cp "$RUNNER_TEMP/parity/parity.json" {out}' in propose
    assert 'render --run "$RUNNER_TEMP/out" --model "$MODEL"' in propose
    assert "render --run packages/eval/published-bench/nano --model nano --check" in propose
    assert models.NANO.published.relative_to(views.ROOT).as_posix() == "packages/eval/published-bench/nano"
    assert proposal.allowed(out) and not triggers(push_paths(BENCH), out)


def test_a_nano_run_checks_the_forge_runtime_against_native_in_ci():
    jobs = _jobs(BENCH)
    job = jobs["parity"]
    assert "needs.plan.outputs.model == 'nano'" in job and "    environment: bench\n" in job
    assert 'node scripts/bench-dist.mjs ../../dist dist "$RUNNER_TEMP/wasm-dist"' in job
    assert '--native "$GITHUB_WORKSPACE/dist" --wasm "$RUNNER_TEMP/wasm-dist" --model-dir "$RUNNER_TEMP/nano"' in job
    assert "name: nano-parity" in job and "--sets-only" in job
    # No score, so no PR, without it in a nano run.
    assert "needs.parity.result == 'success' || (needs.plan.outputs.model == 'full' && needs.parity.result == 'skipped')" in jobs["score"]
